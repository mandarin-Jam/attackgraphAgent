import { AttackgraphError } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import {
  createModelProvider,
  discoverModels,
  inferModelProvider,
  modelProviderTargets,
  parseModelRef,
  resolveModel,
} from "./model.js";

describe("parseModelRef", () => {
  it("splits provider/model at the first slash", () => {
    expect(parseModelRef("openai/gpt-5")).toEqual({ provider: "openai", model: "gpt-5" });
    expect(parseModelRef("openai-compatible/vendor/model")).toEqual({
      provider: "openai-compatible",
      model: "vendor/model",
    });
  });

  it("treats a bare model name as OpenAI", () => {
    expect(parseModelRef("gpt-5")).toEqual({ provider: "openai", model: "gpt-5" });
  });

  it("rejects empty or malformed values", () => {
    expect(() => parseModelRef("  ")).toThrow(AttackgraphError);
    expect(() => parseModelRef("/model")).toThrow(/provider\/model/);
    expect(() => parseModelRef("provider/")).toThrow(/provider\/model/);
  });
});

describe("createModelProvider", () => {
  it("requires an API key for the openai provider", () => {
    expect(() => createModelProvider("openai/gpt-5", {})).toThrow(/OPENAI_API_KEY/);
  });

  it("builds an OpenAI Responses provider", () => {
    const bundle = createModelProvider("openai/gpt-5", { OPENAI_API_KEY: "test-key" });
    expect(bundle.modelName).toBe("gpt-5");
    expect(bundle.useResponses).toBe(true);
    expect(bundle.ref).toEqual({ provider: "openai", model: "gpt-5" });
  });

  it("builds a Chat Completions provider for compatible endpoints", () => {
    const bundle = createModelProvider("openai-compatible/local-model", {
      ATTACKGRAPH_MODEL_BASE_URL: "http://127.0.0.1:11434/v1",
    });
    expect(bundle.modelName).toBe("local-model");
    expect(bundle.useResponses).toBe(false);
  });

  it("builds an OpenAI-compatible provider for DeepSeek", () => {
    const bundle = createModelProvider("deepseek/deepseek-flash", {
      DEEPSEEK_API_KEY: "test-key",
    });
    expect(bundle.modelName).toBe("deepseek-flash");
    expect(bundle.useResponses).toBe(false);
    expect(bundle.ref).toEqual({ provider: "deepseek", model: "deepseek-flash" });
  });

  it("requires a DeepSeek or shared OpenAI key", () => {
    expect(() => createModelProvider("deepseek/deepseek-flash", {})).toThrow(/DEEPSEEK_API_KEY/);
    expect(() =>
      createModelProvider("deepseek/deepseek-flash", { OPENAI_API_KEY: "shared" }),
    ).not.toThrow();
  });

  it("rejects unsupported providers with the supported list", () => {
    const error = (() => {
      try {
        createModelProvider("anthropic/claude", { OPENAI_API_KEY: "test" });
      } catch (caught) {
        return caught as AttackgraphError;
      }
      return undefined;
    })();
    expect(error?.code).toBe("AGENT_ERROR");
    expect(error?.details?.supported).toEqual(["openai", "openai-compatible", "deepseek"]);
  });

  it("resolves a concrete model object without network access", async () => {
    const { model, bundle } = await resolveModel("openai/gpt-5", {
      OPENAI_API_KEY: "test-key",
    });
    expect(model).toBeDefined();
    expect(bundle.modelName).toBe("gpt-5");
    expect(bundle.provider).toBeDefined();
  });
});

describe("inferModelProvider", () => {
  it("recognizes DeepSeek and OpenAI by hostname", () => {
    expect(inferModelProvider("https://api.deepseek.com/v1")).toBe("deepseek");
    expect(inferModelProvider("https://api.openai.com/v1")).toBe("openai");
  });

  it("treats other addresses as OpenAI-compatible", () => {
    expect(inferModelProvider("http://127.0.0.1:11434/v1")).toBe("openai-compatible");
    expect(inferModelProvider("https://gateway.example.com/v1")).toBe("openai-compatible");
    expect(inferModelProvider("not a url")).toBe("openai-compatible");
  });
});

describe("modelProviderTargets", () => {
  it("uses the configured address to pick a single provider", () => {
    expect(
      modelProviderTargets({
        ATTACKGRAPH_MODEL_BASE_URL: "https://api.deepseek.com/v1",
        DEEPSEEK_API_KEY: "deepseek-key",
        OPENAI_API_KEY: "openai-key",
      }),
    ).toEqual([
      { provider: "deepseek", baseUrl: "https://api.deepseek.com/v1", apiKey: "deepseek-key" },
    ]);
  });

  it("lists every provider with a key when no address is set", () => {
    expect(
      modelProviderTargets({ DEEPSEEK_API_KEY: "deepseek-key", OPENAI_API_KEY: "openai-key" }),
    ).toEqual([
      { provider: "openai", baseUrl: "https://api.openai.com/v1", apiKey: "openai-key" },
      { provider: "deepseek", baseUrl: "https://api.deepseek.com/v1", apiKey: "deepseek-key" },
    ]);
  });
});

describe("discoverModels", () => {
  it("reads model ids from the provider address", async () => {
    const requested: string[] = [];
    const catalog = await discoverModels({
      env: { ATTACKGRAPH_MODEL_BASE_URL: "https://api.deepseek.com/v1", DEEPSEEK_API_KEY: "key" },
      fetch: (async (input: string | URL | Request) => {
        requested.push(String(input));
        return new Response(
          JSON.stringify({ data: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }] }),
          { status: 200 },
        );
      }) as typeof fetch,
    });

    expect(requested).toEqual(["https://api.deepseek.com/v1/models"]);
    expect(catalog.errors).toEqual([]);
    expect(catalog.models).toEqual([
      { value: "deepseek/deepseek-chat", provider: "deepseek", model: "deepseek-chat" },
      { value: "deepseek/deepseek-reasoner", provider: "deepseek", model: "deepseek-reasoner" },
    ]);
  });

  it("does not require a key for a local OpenAI-compatible endpoint", async () => {
    let authorization: string | undefined = "unset";
    const catalog = await discoverModels({
      env: { ATTACKGRAPH_MODEL_BASE_URL: "http://127.0.0.1:11434/v1" },
      fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
        authorization = new Headers(init?.headers).get("authorization") ?? undefined;
        return new Response(JSON.stringify({ data: [{ id: "qwen3" }] }), { status: 200 });
      }) as typeof fetch,
    });

    expect(authorization).toBeUndefined();
    expect(catalog.models).toEqual([
      { value: "openai-compatible/qwen3", provider: "openai-compatible", model: "qwen3" },
    ]);
  });

  it("reports missing keys and unreachable addresses without throwing", async () => {
    const missing = await discoverModels({ env: {} });
    expect(missing.models).toEqual([]);
    expect(missing.errors[0]?.message).toMatch(/未配置/);

    const failed = await discoverModels({
      env: { OPENAI_API_KEY: "key" },
      fetch: (async () => new Response("nope", { status: 500 })) as typeof fetch,
    });
    expect(failed.models).toEqual([]);
    expect(failed.errors[0]).toMatchObject({ provider: "openai", message: "HTTP 500" });
  });
});
