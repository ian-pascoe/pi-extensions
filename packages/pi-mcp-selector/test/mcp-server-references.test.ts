import type { ToolInfo } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vite-plus/test";
import {
  getMcpServerCatalogue,
  matchMcpServers,
  transformMcpServerReferences,
  type McpServer,
} from "../src/mcp-server-references.js";

type CatalogueTool = Pick<ToolInfo, "exposure" | "namespace">;

const tool = (
  namespace: string,
  exposure: ToolInfo["exposure"] = "codemode",
  details: { aliases?: string[]; description?: string; instructions?: string } = {},
): CatalogueTool => ({ exposure, namespace: { name: namespace, ...details } });

const servers: McpServer[] = [
  { name: "github", namespace: "mcp__github" },
  { name: "dev-radius", namespace: "mcp__dev_radius" },
  { name: "git", namespace: "mcp__git" },
];

const link = (text: string, name: string, namespace: string): string =>
  `[${text}](mcp://${name} "MCP server ${namespace}")`;

describe("MCP Server References", () => {
  test("builds catalogue from non-hidden mcp__ namespaces with alias and heading-stripped description", () => {
    expect(
      getMcpServerCatalogue([
        tool("mcp__dev_radius", "codemode", {
          aliases: ["dev-radius", "other"],
          instructions: "#\n## \n  ## Query radius  \nMore.",
        }),
        tool("mcp__github", "direct", { description: "  Search code.  ", instructions: "ignored" }),
        tool("mcp__github", "codemode"),
        tool("mcp__bad", "codemode", { aliases: ["not a name"], description: "#hashtag" }),
        tool("mcp__off", "hidden"),
        tool("mcp__", "direct"),
        tool("mcp__a.b", "direct"),
        tool("docs", "direct"),
      ]),
    ).toEqual([
      { name: "bad", namespace: "mcp__bad", description: "#hashtag" },
      { name: "dev-radius", namespace: "mcp__dev_radius", description: "Query radius" },
      { name: "github", namespace: "mcp__github", description: "Search code." },
    ]);
  });

  test("matches servers case-insensitively with prefix priority and hyphen/underscore folding", () => {
    expect(matchMcpServers(servers, "GIT").map((server) => server.name)).toEqual(["git", "github"]);
    expect(matchMcpServers(servers, "dev_ra")).toEqual([servers[1]]);
    expect(matchMcpServers(servers, "v-r")).toEqual([servers[1]]);
    expect(matchMcpServers(servers, "zzz")).toEqual([]);
  });

  test("converts known names with hyphen/underscore folding and is idempotent", () => {
    const converted = transformMcpServerReferences(
      "Ask &github: use &dev_radius and &dev-radius.",
      servers,
    );
    expect(converted).toBe(
      `Ask ${link("&github", "github", "mcp__github")}: use ${link("&dev_radius", "dev-radius", "mcp__dev_radius")} and ${link("&dev-radius", "dev-radius", "mcp__dev_radius")}.`,
    );
    expect(transformMcpServerReferences(converted, servers)).toBe(converted);
  });

  test("leaves HTML entities, URIs, code, links, and non-boundary tokens literal", () => {
    const allServers: McpServer[] = [...servers, { name: "amp", namespace: "mcp__amp" }];
    for (const text of [
      "Tom &amp; Jerry",
      "&github:res",
      "foo&github",
      "&githubs",
      "&Github",
      "`&github`",
      "[&github](https://example.com)",
      "&#123",
    ]) {
      expect(transformMcpServerReferences(text, allServers)).toBe(text);
    }
    expect(transformMcpServerReferences("Use &amp.", allServers)).toBe(
      `Use ${link("&amp", "amp", "mcp__amp")}.`,
    );
  });
});
