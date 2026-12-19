#!/usr/bin/env node
/**
 * Breaking-change detector for the OpenAPI document (#1980).
 *
 * Compares a base spec (main) against a pull-request spec and reports
 * removals, type changes, new required inputs, and narrowed enums. No external
 * binary is needed; this is a focused equivalent of `oasdiff breaking` for the
 * surface this API uses.
 *
 *   node scripts/openapi-breaking-diff.mjs base.json head.json \
 *     --summary-file summary.md --json-file report.json
 *
 * Exit code 0 = no breaking changes, 1 = breaking changes found, 2 = bad input.
 */
import { readFileSync, writeFileSync } from "node:fs";

const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];

function jsonType(schema) {
  if (!schema || typeof schema !== "object") return "unknown";
  if (schema.$ref) return `ref:${schema.$ref}`;
  if (Array.isArray(schema.type)) return [...schema.type].sort().join("|");
  if (schema.type) return schema.type;
  if (schema.properties) return "object";
  if (schema.items) return "array";
  if (schema.enum) return "enum";
  if (schema.anyOf || schema.oneOf || schema.allOf) return "union";
  return "unknown";
}

function resolveRef(spec, schema) {
  if (!schema || typeof schema !== "object" || !schema.$ref) return schema;
  const path = schema.$ref.replace(/^#\//, "").split("/");
  let current = spec;
  for (const segment of path) {
    current = current?.[segment];
  }
  return current ?? schema;
}

function compareSchema(specBase, specHead, baseSchema, headSchema, path, findings) {
  const base = resolveRef(specBase, baseSchema);
  const head = resolveRef(specHead, headSchema);
  if (!base || !head) return;
  const baseType = jsonType(base);
  const headType = jsonType(head);
  if (baseType.startsWith("ref:") || headType.startsWith("ref:")) return;

  if (baseType !== headType) {
    findings.push(`${path}: type changed from ${baseType} to ${headType}`);
    return;
  }

  if (baseType === "object") {
    const baseProps = base.properties ?? {};
    const headProps = head.properties ?? {};
    for (const prop of Object.keys(baseProps)) {
      if (!(prop in headProps)) {
        findings.push(`${path}.${prop}: property removed`);
      } else {
        compareSchema(specBase, specHead, baseProps[prop], headProps[prop], `${path}.${prop}`, findings);
      }
    }
    const baseRequired = new Set(base.required ?? []);
    const headRequired = new Set(head.required ?? []);
    for (const required of headRequired) {
      if (!baseRequired.has(required)) {
        findings.push(`${path}.${required}: newly required property`);
      }
    }
    for (const prop of Object.keys(headProps)) {
      if (!(prop in baseProps) && headRequired.has(prop)) {
        findings.push(`${path}.${prop}: new required property`);
      }
    }
  }

  if (baseType === "array" && base.items && head.items) {
    compareSchema(specBase, specHead, base.items, head.items, `${path}[]`, findings);
  }

  if (Array.isArray(base.enum)) {
    const headEnum = new Set(Array.isArray(head.enum) ? head.enum : []);
    for (const value of base.enum) {
      if (!headEnum.has(value)) findings.push(`${path}: enum value "${String(value)}" removed`);
    }
  }
}

function compareParameters(specBase, specHead, baseParams = [], headParams = [], path, findings) {
  const baseByName = new Map(baseParams.map((p) => [`${p.in}:${p.name}`, p]));
  const headByName = new Map(headParams.map((p) => [`${p.in}:${p.name}`, p]));
  for (const [key, param] of baseByName) {
    if (!headByName.has(key)) findings.push(`${path}: parameter ${key} removed`);
  }
  for (const [key, param] of headByName) {
    const previous = baseByName.get(key);
    if (!previous && param.required) findings.push(`${path}: new required parameter ${key}`);
    if (previous && !previous.required && param.required) findings.push(`${path}: parameter ${key} became required`);
    if (previous && param.schema) {
      compareSchema(specBase, specHead, previous.schema, param.schema, `${path} param ${key}`, findings);
    }
  }
}

function compareContent(specBase, specHead, baseContent = {}, headContent = {}, path, findings) {
  for (const mediaType of Object.keys(baseContent)) {
    if (!(mediaType in headContent)) {
      findings.push(`${path}: content type ${mediaType} removed`);
      continue;
    }
    compareSchema(
      specBase,
      specHead,
      baseContent[mediaType]?.schema,
      headContent[mediaType]?.schema,
      `${path} (${mediaType})`,
      findings,
    );
  }
}

export function diffOpenApi(base, head) {
  const findings = [];
  const basePaths = base.paths ?? {};
  const headPaths = head.paths ?? {};

  for (const route of Object.keys(basePaths)) {
    if (!(route in headPaths)) {
      findings.push(`path ${route}: removed`);
      continue;
    }
    const baseItem = basePaths[route] ?? {};
    const headItem = headPaths[route] ?? {};
    const basePathParams = baseItem.parameters ?? [];
    const headPathParams = headItem.parameters ?? [];
    compareParameters(base, head, basePathParams, headPathParams, `path ${route}`, findings);

    for (const method of METHODS) {
      if (!(method in baseItem)) continue;
      if (!(method in headItem)) {
        findings.push(`${method.toUpperCase()} ${route}: operation removed`);
        continue;
      }
      const operationPath = `${method.toUpperCase()} ${route}`;
      const baseOp = baseItem[method] ?? {};
      const headOp = headItem[method] ?? {};
      compareParameters(base, head, baseOp.parameters ?? [], headOp.parameters ?? [], operationPath, findings);

      if (baseOp.requestBody?.content) {
        if (!headOp.requestBody?.content) {
          findings.push(`${operationPath}: request body removed`);
        } else {
          compareContent(base, head, baseOp.requestBody.content, headOp.requestBody.content, `${operationPath} requestBody`, findings);
        }
      }

      const baseResponses = baseOp.responses ?? {};
      const headResponses = headOp.responses ?? {};
      for (const status of Object.keys(baseResponses)) {
        if (!(status in headResponses)) {
          findings.push(`${operationPath}: response ${status} removed`);
          continue;
        }
        compareContent(
          base,
          head,
          baseResponses[status]?.content,
          headResponses[status]?.content,
          `${operationPath} response ${status}`,
          findings,
        );
      }
    }
  }

  return findings;
}

function renderSummary(findings, baseLabel, headLabel) {
  const lines = ["## OpenAPI breaking-change check", ""];
  lines.push(`Base: \`${baseLabel}\` · Head: \`${headLabel}\``, "");
  if (findings.length === 0) {
    lines.push("No breaking API changes detected. :white_check_mark:");
  } else {
    lines.push(`Found **${findings.length}** breaking API change(s):`, "");
    for (const finding of findings) lines.push(`- ${finding}`);
    lines.push(
      "",
      "Add the `api-breaking` label and a `.changeset/*.md` entry to acknowledge and document this change.",
    );
  }
  return `${lines.join("\n")}\n`;
}

function main(argv) {
  const positional = argv.filter((arg) => !arg.startsWith("--"));
  const valueOf = (name) => {
    const index = argv.indexOf(name);
    return index === -1 ? undefined : argv[index + 1];
  };
  const [baseFile, headFile] = positional;
  if (!baseFile || !headFile) {
    console.error("Usage: node scripts/openapi-breaking-diff.mjs base.json head.json [--summary-file f] [--json-file f]");
    return 2;
  }
  let base;
  let head;
  try {
    base = JSON.parse(readFileSync(baseFile, "utf8"));
    head = JSON.parse(readFileSync(headFile, "utf8"));
  } catch (error) {
    console.error(`Could not read OpenAPI specs: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  const findings = diffOpenApi(base, head);
  const summaryFile = valueOf("--summary-file");
  const jsonFile = valueOf("--json-file");
  if (summaryFile) writeFileSync(summaryFile, renderSummary(findings, baseFile, headFile), "utf8");
  if (jsonFile) writeFileSync(jsonFile, JSON.stringify({ breaking: findings.length > 0, findings }, null, 2), "utf8");
  console.log(renderSummary(findings, baseFile, headFile));
  return findings.length > 0 ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("openapi-breaking-diff.mjs")) {
  process.exitCode = main(process.argv.slice(2));
}
