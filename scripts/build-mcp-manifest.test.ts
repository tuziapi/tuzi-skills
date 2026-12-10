import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildManifest, safePath, serializeManifest } from "./build-mcp-manifest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })));

function put(dir: string, path: string, value: string | object) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), typeof value === "string" ? value : JSON.stringify(value));
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "tuzi-manifest-"));
  dirs.push(dir);
  put(dir, ".claude-plugin/marketplace.json", {
    metadata: { version: "1.0.0" },
    plugins: [{ name: "content-skills", skills: ["./skills/tuzi-test"] }],
  });
  put(dir, "mcp/skills.json", { "tuzi-test": {
    adapter: "text", dependencies: [], required_capabilities: [], optional_capabilities: [], outputs: ["text"], limitations: [],
  } });
  put(dir, "mcp/INSTRUCTIONS.md", "MCP instructions");
  put(dir, "mcp/adapters/text.md", "Text adapter");
  put(dir, "skills/tuzi-test/SKILL.md", "---\nname: tuzi-test\ndescription: >-\n  多行 YAML\n  description\n---\nBody\n");
  put(dir, "skills/tuzi-test/references/styles/nested.md", "Nested style");
  put(dir, "skills/tuzi-test/prompts/system.md", "Prompt");
  put(dir, "skills/tuzi-test/scripts/private.md", "Must not be served");
  put(dir, "skills/tuzi-test/.env", "secret=must-not-be-served");
  return dir;
}

function changePolicy(dir: string, update: (value: any) => void) {
  const path = join(dir, "mcp/skills.json");
  const value = JSON.parse(readFileSync(path, "utf8"));
  update(value["tuzi-test"]);
  writeFileSync(path, JSON.stringify(value));
}

describe("MCP catalog", () => {
  test("real repository is complete, deterministic and current", () => {
    const manifest = buildManifest(root);
    expect(manifest.skills.length).toBe(19);
    expect(serializeManifest(root)).toBe(readFileSync(join(root, "mcp/manifest.json"), "utf8"));
    expect(new Set(manifest.files.map(file => file.path)).size).toBe(manifest.files.length);
    for (const file of manifest.files) {
      const data = readFileSync(join(root, file.path));
      expect(data.length).toBe(file.size);
      expect(createHash("sha256").update(data).digest("hex")).toBe(file.sha256);
    }
  });

  test("loads YAML and nested resources, excludes scripts and secrets", () => {
    const manifest = buildManifest(fixture());
    expect(manifest.skills[0].description).toBe("多行 YAML description");
    expect(manifest.skills[0].resources).toEqual([
      "skills/tuzi-test/prompts/system.md", "skills/tuzi-test/references/styles/nested.md",
    ]);
    expect(manifest.files.some(f => f.path.includes("scripts/") || f.path.endsWith(".env"))).toBe(false);
  });

  test("resource edits invalidate catalog and preserve byte sizes for UTF-8", () => {
    const dir = fixture();
    const old = serializeManifest(dir);
    put(dir, "skills/tuzi-test/prompts/system.md", "新提示词");
    expect(serializeManifest(dir)).not.toBe(old);
    expect(buildManifest(dir).files.find(f => f.path.endsWith("prompts/system.md"))!.size).toBe(12);
  });

  test("rejects unregistered new skill", () => {
    const dir = fixture();
    put(dir, "skills/tuzi-new/SKILL.md", "---\nname: tuzi-new\ndescription: New\n---");
    expect(() => buildManifest(dir)).toThrow("must match exactly");
  });

  test("rejects invalid version and incomplete policy declarations", () => {
    const dir = fixture();
    const path = join(dir, ".claude-plugin/marketplace.json");
    const marketplace = JSON.parse(readFileSync(path, "utf8"));
    marketplace.metadata.version = null;
    put(dir, ".claude-plugin/marketplace.json", marketplace);
    expect(() => buildManifest(dir)).toThrow("stable semver");
    marketplace.metadata.version = "1.0.0";
    put(dir, ".claude-plugin/marketplace.json", marketplace);
    changePolicy(dir, policy => delete policy.limitations);
    expect(() => buildManifest(dir)).toThrow("Invalid policy");
  });

  test("rejects missing resources, oversized files and malformed metadata", () => {
    const dir = fixture();
    rmSync(join(dir, "mcp/adapters/text.md"));
    expect(() => buildManifest(dir)).toThrow();
    put(dir, "mcp/adapters/text.md", "x".repeat(262145));
    expect(() => buildManifest(dir)).toThrow("256 KiB");
    put(dir, "mcp/adapters/text.md", "text");
    put(dir, "skills/tuzi-test/SKILL.md", "---\nname: wrong-name\ndescription: test\n---");
    expect(() => buildManifest(dir)).toThrow("Invalid name");
  });

  test("rejects traversal, absolute paths and symlinked resources", () => {
    const dir = fixture();
    for (const path of ["../escape.md", "/tmp/test.md", "mcp/../secret.md", "mcp//test.md", "mcp/%2e%2e/a", "mcp\\secret.md"]) {
      expect(() => safePath(dir, path)).toThrow("Unsafe");
    }
    symlinkSync(join(dir, "mcp/INSTRUCTIONS.md"), join(dir, "skills/tuzi-test/references/linked.md"));
    expect(() => buildManifest(dir)).toThrow("Symlink");
  });

  test("rejects unknown capabilities and dependency errors", () => {
    const dir = fixture();
    changePolicy(dir, p => p.required_capabilities = ["fake_capability"]);
    expect(() => buildManifest(dir)).toThrow("Unknown capability");
    changePolicy(dir, p => { p.required_capabilities = []; p.dependencies = ["tuzi-missing"]; });
    expect(() => buildManifest(dir)).toThrow("Invalid dependency");
    changePolicy(dir, p => p.dependencies = ["tuzi-test"]);
    expect(() => buildManifest(dir)).toThrow("Invalid dependency");
  });

  test("detects multi-skill dependency cycles", () => {
    const dir = fixture();
    put(dir, ".claude-plugin/marketplace.json", { metadata: { version: "1.0.0" }, plugins: [
      { name: "content-skills", skills: ["./skills/tuzi-test", "./skills/tuzi-second"] },
    ] });
    put(dir, "skills/tuzi-second/SKILL.md", "---\nname: tuzi-second\ndescription: Second\n---");
    const policy = JSON.parse(readFileSync(join(dir, "mcp/skills.json"), "utf8"));
    policy["tuzi-second"] = { ...policy["tuzi-test"], dependencies: ["tuzi-test"] };
    policy["tuzi-test"].dependencies = ["tuzi-second"];
    put(dir, "mcp/skills.json", policy);
    expect(() => buildManifest(dir)).toThrow("Dependency cycle");
  });

  test("discovery distinguishes generation from publishing and file export", () => {
    const manifest = buildManifest(root);
    const skills = new Map(manifest.skills.map(skill => [skill.id, skill]));
    expect(skills.get("tuzi-slide-deck")!.optional_capabilities).toContain("document_export");
    expect(skills.get("tuzi-post-to-x")!.required_capabilities).toEqual(["x_publish"]);
    expect(skills.get("tuzi-short-video")!.dependencies).toEqual(["tuzi-video-gen"]);
    expect(skills.get("tuzi-copy-polish")!.required_capabilities).toEqual([]);
    expect(skills.get("tuzi-danger-gemini-web")!.required_capabilities).toEqual(["gemini_web_session"]);
  });
});
