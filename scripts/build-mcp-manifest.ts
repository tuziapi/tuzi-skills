import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

type Policy = {
  adapter: string;
  dependencies: string[];
  required_capabilities: string[];
  optional_capabilities: string[];
  outputs: string[];
  limitations: string[];
};

export const defaults = {
  repository: "https://github.com/tuziapi/tuzi-skills.git",
  ref: "main",
  manifest_path: "mcp/manifest.json",
  skills_path: "skills",
  sync: {
    enabled: true,
    on_startup: true,
    interval_seconds: 300,
    failure_policy: "use_last_good",
    activation: "atomic",
    execute_scripts: false,
  },
};

const capabilities = {
  image_generation: { suggested_tools: ["generate_image"], description: "图片生成；异步结果按实际工具协议查询，例如 get_image_result。" },
  video_generation: { suggested_tools: ["submit_video", "get_video"], description: "提交并查询视频任务；需宿主启用视频能力。" },
  image_compression: { suggested_tools: [], description: "对原始图片文件进行压缩和格式转换。" },
  markdown_rendering: { suggested_tools: [], description: "执行 Markdown 主题与插件渲染，输出 HTML。" },
  document_export: { suggested_tools: [], description: "将页面图片导出为真实 PPTX/PDF 文件。" },
  video_editing: { suggested_tools: [], description: "视频抽帧、拼接、音轨和字幕处理，按实际子能力使用。" },
  file_write: { suggested_tools: [], description: "在用户授权的目标文件或仓库中保存结果。" },
  web_content_read: { suggested_tools: [], description: "从网页读取真实内容；必要时使用已授权浏览器会话。" },
  x_content_read: { suggested_tools: [], description: "读取 X 推文、线程或文章的真实内容。" },
  x_publish: { suggested_tools: [], description: "使用授权账号发布到 X。" },
  wechat_publish: { suggested_tools: [], description: "使用授权账号保存公众号草稿或发布内容。" },
  gemini_web_session: { suggested_tools: [], description: "独立接入 Gemini Web 会话。" },
};

function fail(message: string): never {
  throw new Error(message);
}

export function safePath(root: string, path: string): string {
  if (!/^[a-zA-Z0-9_./-]+$/.test(path) || path.split("/").some(p => !p || p === "." || p === "..")) {
    fail(`Unsafe repository path: ${path}`);
  }
  let full = resolve(root);
  for (const part of path.split("/")) {
    full = join(full, part);
    if (lstatSync(full).isSymbolicLink()) fail(`Symlink is not allowed: ${path}`);
  }
  return full;
}

function read(root: string, path: string): Buffer {
  const full = safePath(root, path);
  if (!lstatSync(full).isFile()) fail(`Expected file: ${path}`);
  return readFileSync(full);
}

function markdownFiles(root: string, path: string): string[] {
  const full = safePath(root, path);
  const stat = lstatSync(full);
  if (stat.isDirectory()) {
    return readdirSync(full).sort().flatMap(name => markdownFiles(root, `${path}/${name}`));
  }
  return stat.isFile() && path.endsWith(".md") ? [path] : [];
}

function metadata(root: string, path: string, id: string): { name: string; description: string } {
  const text = read(root, path).toString("utf8");
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) fail(`Missing frontmatter: ${path}`);
  const data = Bun.YAML.parse(match[1]) as Record<string, unknown>;
  if (!data || data.name !== id || typeof data.description !== "string" || !data.description.trim()) {
    fail(`Invalid name or description: ${path}`);
  }
  return { name: id, description: data.description.trim() };
}

export function buildManifest(root: string) {
  const marketplace = JSON.parse(read(root, ".claude-plugin/marketplace.json").toString("utf8"));
  const policies: Record<string, Policy> = JSON.parse(read(root, "mcp/skills.json").toString("utf8"));
  if (typeof marketplace.metadata?.version !== "string" || !/^\d+\.\d+\.\d+$/.test(marketplace.metadata.version)) {
    fail("Marketplace version must be a stable semver string");
  }
  const categories = new Map<string, string>();
  for (const plugin of marketplace.plugins) {
    if (typeof plugin.name !== "string" || !plugin.name.trim()) fail("Missing category name");
    for (const path of plugin.skills) {
      if (!/^\.\/skills\/tuzi-[a-z0-9-]+$/.test(path)) fail(`Invalid marketplace skill: ${path}`);
      const id = path.slice("./skills/".length);
      if (categories.has(id)) fail(`Duplicate skill: ${id}`);
      categories.set(id, plugin.name);
    }
  }
  const diskIds = readdirSync(safePath(root, "skills")).filter(id => {
    const full = safePath(root, `skills/${id}`);
    return lstatSync(full).isDirectory() && existsSync(join(full, "SKILL.md"));
  }).sort();
  const ids = [...categories.keys()].sort();
  if (!ids.length || JSON.stringify(diskIds) !== JSON.stringify(ids) || JSON.stringify(Object.keys(policies).sort()) !== JSON.stringify(ids)) {
    fail("Skills on disk, marketplace and mcp/skills.json must match exactly");
  }
  const files = new Set<string>(["mcp/INSTRUCTIONS.md"]);
  const skills = ids.map(id => {
    const policy = policies[id];
    const fields = ["adapter", "dependencies", "required_capabilities", "optional_capabilities", "outputs", "limitations"];
    if (Object.keys(policy).sort().join() !== fields.sort().join() || !["image", "video", "text", "external"].includes(policy.adapter)) {
      fail(`Invalid policy: ${id}`);
    }
    for (const field of fields.filter(f => f !== "adapter")) {
      const value = policy[field as keyof Policy];
      if (!Array.isArray(value) || value.some(v => typeof v !== "string" || !v.trim()) || new Set(value).size !== value.length) fail(`Invalid ${field}: ${id}`);
    }
    for (const dep of policy.dependencies) {
      if (!categories.has(dep) || dep === id) fail(`Invalid dependency ${dep}: ${id}`);
    }
    for (const cap of [...policy.required_capabilities, ...policy.optional_capabilities]) {
      if (!Object.hasOwn(capabilities, cap)) fail(`Unknown capability ${cap}: ${id}`);
    }
    const path = `skills/${id}`;
    const entrypoint = `${path}/SKILL.md`;
    const adapter = `mcp/adapters/${policy.adapter}.md`;
    const resources = ["references", "prompts"].flatMap(dir => {
      const target = `${path}/${dir}`;
      return existsSync(join(root, target)) ? markdownFiles(root, target) : [];
    }).sort();
    [entrypoint, adapter, ...resources].forEach(file => files.add(file));
    return { id, ...metadata(root, entrypoint, id), category: categories.get(id)!, ...policy, adapter, entrypoint, resources };
  });
  const visiting = new Set<string>();
  const visited = new Set<string>();
  function visit(id: string) {
    if (visiting.has(id)) fail(`Dependency cycle: ${id}`);
    if (visited.has(id)) return;
    visiting.add(id);
    policies[id].dependencies.forEach(visit);
    visiting.delete(id);
    visited.add(id);
  }
  ids.forEach(visit);
  const entries = [...files].sort().map(path => {
    const data = read(root, path);
    if (data.length > 262144) fail(`Markdown file exceeds 256 KiB: ${path}`);
    return { path, size: data.length, sha256: createHash("sha256").update(data).digest("hex") };
  });
  if (entries.length > 2048 || entries.reduce((sum, file) => sum + file.size, 0) > 16777216) fail("Snapshot exceeds limits");
  return {
    schema_version: 1,
    version: marketplace.metadata.version,
    defaults,
    instructions: "mcp/INSTRUCTIONS.md",
    capabilities,
    skills,
    files: entries,
  };
}

export function serializeManifest(root: string): string {
  const output = `${JSON.stringify(buildManifest(root), null, 2)}\n`;
  if (Buffer.byteLength(output) > 2097152) fail("Manifest exceeds 2 MiB");
  return output;
}

if (import.meta.main) {
  try {
    if (process.argv.slice(2).some(arg => arg !== "--check")) fail("Usage: bun scripts/build-mcp-manifest.ts [--check]");
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const output = serializeManifest(root);
    const path = join(root, defaults.manifest_path);
    if (process.argv.includes("--check")) {
      if (!existsSync(path) || readFileSync(path, "utf8") !== output) fail("Stale mcp/manifest.json; run bun scripts/build-mcp-manifest.ts");
    } else {
      writeFileSync(path, output);
    }
    const manifest = JSON.parse(output);
    console.log(`MCP manifest OK: ${manifest.skills.length} skills, ${manifest.files.length} files`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
