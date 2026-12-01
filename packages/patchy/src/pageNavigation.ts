/**
 * What a page's script writes to leave its frame, which the frame's sandbox refuses: opening a
 * window does nothing, and navigating the frame leaves the patch blank until a reload. Builds
 * warn about each, naming what works instead. Repo builds check the company's own source through
 * `pageImports`; a single HTML file's inline scripts are checked by `htmlNavigationWarnings`.
 */
import { parse } from "@babel/parser";
import type { Node } from "@babel/types";
import * as parse5 from "parse5";

// Babel marks each AST node with a string `type`; locations and plain values have none.
const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";

const windows = new Set(["window", "globalThis", "self", "top", "parent"]);

/** `object.name` or `object["name"]`, with or without `?.`: its object and property name. */
const member = (node: Node | null | undefined) => {
  if (node?.type !== "MemberExpression" && node?.type !== "OptionalMemberExpression")
    return undefined;
  const name =
    !node.computed && node.property.type === "Identifier"
      ? node.property.name
      : node.computed && node.property.type === "StringLiteral"
        ? node.property.value
        : undefined;
  return name === undefined ? undefined : { object: node.object, name };
};

const isWindow = (node: Node) => node.type === "Identifier" && windows.has(node.name);

/** `window.location` or `document.location`: the page's own, whatever the scope names. */
const isQualifiedLocation = (node: Node) => {
  const access = member(node);
  return (
    access?.name === "location" &&
    (isWindow(access.object) ||
      (access.object.type === "Identifier" && access.object.name === "document"))
  );
};

/** A bare `location` may be the company's own variable, so only what a string can't do counts. */
const isLocation = (node: Node) =>
  isQualifiedLocation(node) || (node.type === "Identifier" && node.name === "location");

type Finding = "open" | "navigate";

/** What this one node does to leave the frame, if anything. */
const finding = (node: Node): Finding | undefined => {
  if (node.type === "CallExpression" || node.type === "OptionalCallExpression") {
    const callee = member(node.callee);
    if (callee === undefined) return undefined;
    if (callee.name === "open" && isWindow(callee.object)) return "open";
    if (callee.name === "assign" && isLocation(callee.object)) return "navigate";
    if (callee.name === "replace" && isQualifiedLocation(callee.object)) return "navigate";
    return undefined;
  }
  if (node.type === "AssignmentExpression" && node.operator === "=") {
    if (isQualifiedLocation(node.left)) return "navigate";
    const target = member(node.left);
    if (target?.name === "href" && isLocation(target.object)) return "navigate";
  }
  return undefined;
};

const advice: Record<Finding, string> = {
  open: "window.open() does nothing in a patch: its frame can't open windows. Use a link (<a href>), or the client's openLink(url) from a button; Patchy asks the viewer, then opens the tab.",
  navigate:
    "navigating with location leaves the patch blank: its frame can't load another page. For a page of this patch use the client's route.set(path); for another site use a link (<a href>) or the client's openLink(url)."
};

/** A warning for each place a parsed script tries to leave the frame, as `where:line: advice`. */
export const navigationWarnings = (program: Node, where: string): string[] => {
  const warnings: string[] = [];
  const visit = (node: Node): void => {
    const found = finding(node);
    if (found !== undefined)
      warnings.push(`${where}:${node.loc?.start.line ?? 1}: ${advice[found]}`);
    const values: ReadonlyArray<unknown> = Object.values(node);
    for (const value of values)
      for (const child of Array.isArray(value) ? value : [value]) if (isNode(child)) visit(child);
  };
  visit(program);
  return warnings;
};

/** Past this, an inline script is a built bundle: its libraries, not what the company wrote. */
const maxInlineScript = 1024 * 1024;

// The script types HTML runs as JavaScript; an empty type means the default.
const javascriptType =
  /^(?:|module|(?:text|application)\/(?:x-)?(?:java|ecma)script|text\/(?:jscript|livescript))$/;

/**
 * The same warnings for a single HTML file's inline scripts, each named by its place among them.
 * A script Babel can't read is left to the browser to report: this check only ever warns.
 */
export const htmlNavigationWarnings = (html: string): string[] => {
  const warnings: string[] = [];
  let scripts = 0;
  const visit = (node: parse5.DefaultTreeAdapterMap["node"]): void => {
    if ("tagName" in node && node.tagName === "script") {
      const attribute = (name: string) => node.attrs.find((entry) => entry.name === name)?.value;
      const type = attribute("type")?.trim().toLowerCase() ?? "";
      if (attribute("src") !== undefined || !javascriptType.test(type)) return;
      scripts++;
      const code = node.childNodes.map((child) => ("value" in child ? child.value : "")).join("");
      if (code.length > maxInlineScript) return;
      try {
        const { program } = parse(code, {
          sourceType: type === "module" ? "module" : "script",
          errorRecovery: true
        });
        warnings.push(...navigationWarnings(program, `inline <script> ${scripts}`));
      } catch {
        // Not JavaScript Babel reads; nothing to say about it here.
      }
      return;
    }
    if ("content" in node) visit(node.content);
    if ("childNodes" in node) for (const child of node.childNodes) visit(child);
  };
  visit(parse5.parse(html));
  return warnings;
};
