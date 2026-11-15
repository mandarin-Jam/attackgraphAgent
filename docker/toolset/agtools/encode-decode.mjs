import { enumValue, fail, main, readInput, requireString, writeResponse } from "./common.mjs";

const TOOL = "encode_decode";
const SCHEMES = ["base64", "base64url", "hex", "url", "html", "json"];
const HTML_ENTITIES = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function encodeBase64(text) {
  return Buffer.from(text, "utf8").toString("base64");
}

function decodeBase64(text) {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) {
    fail("base64 输入格式非法");
  }
  return Buffer.from(text, "base64").toString("utf8");
}

function encodeBase64Url(text) {
  return Buffer.from(text, "utf8").toString("base64url");
}

function decodeBase64Url(text) {
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(text)) fail("base64url 输入格式非法");
  return Buffer.from(text, "base64url").toString("utf8");
}

function decodeHtml(text) {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_match, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function convert(action, scheme, text) {
  if (action === "encode") {
    switch (scheme) {
      case "base64":
        return encodeBase64(text);
      case "base64url":
        return encodeBase64Url(text);
      case "hex":
        return Buffer.from(text, "utf8").toString("hex");
      case "url":
        return encodeURIComponent(text);
      case "html":
        return text.replace(/[&<>"']/g, (character) => HTML_ENTITIES[character]);
      case "json":
        return JSON.stringify(text);
      default:
        fail(`不支持的 scheme: ${scheme}`);
    }
  }
  switch (scheme) {
    case "base64":
      return decodeBase64(text);
    case "base64url":
      return decodeBase64Url(text);
    case "hex": {
      if (!/^(?:[0-9a-fA-F]{2})*$/.test(text)) fail("hex 输入格式非法");
      return Buffer.from(text, "hex").toString("utf8");
    }
    case "url":
      try {
        return decodeURIComponent(text);
      } catch {
        fail("url 输入格式非法");
      }
      break;
    case "html":
      return decodeHtml(text);
    case "json": {
      const parsed = JSON.parse(text);
      if (typeof parsed !== "string") fail("json decode 需要 JSON 字符串");
      return parsed;
    }
    default:
      fail(`不支持的 scheme: ${scheme}`);
  }
}

main(async () => {
  const [requestPath, responsePath] = process.argv.slice(2);
  if (!requestPath || !responsePath) fail("usage: encode-decode.mjs <request> <response>");
  const input = readInput(requestPath, TOOL);

  const action = enumValue(input, "action", ["encode", "decode"]);
  const scheme = enumValue(input, "scheme", SCHEMES);
  const text = requireString(input, "text", { maxLength: 1024 * 1024, allowControl: true });
  if (Buffer.byteLength(text, "utf8") > 1024 * 1024) fail("text 超过 1 MiB 上限");

  writeResponse(responsePath, { action, scheme, result: convert(action, scheme, text) });
});
