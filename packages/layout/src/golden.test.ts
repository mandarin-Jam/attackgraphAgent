import { describe, expect, it } from "vitest";
import { goldenProjection, largeProjection } from "./fixtures.js";
import { hashLayout, hashSvg } from "./hash.js";
import { layoutIncremental } from "./incremental.js";
import { layoutGraph } from "./layout.js";
import { renderSvg } from "./svg.js";

/** Update only for an intentional layout/render change (DESIGN F.5.3). */
const GOLDEN_LAYOUT_HASH = "487eed649eade62abf72f2d79da8c4035f8f431db4f2c3b301abe0141c352830";
const GOLDEN_SVG_HASH = "e707c0d94af32dc04f106e354153e28ba09ef1e8e49ef1a5bda7c3a1b73d915c";

describe("LAY-6 golden layout", () => {
  it("reproduces the golden layout hash byte for byte", async () => {
    const projection = goldenProjection();
    const layout = await layoutGraph(projection);

    expect(layout.nodes).toHaveLength(20);
    expect(layout.edges).toHaveLength(23);
    expect(hashLayout(layout)).toBe(GOLDEN_LAYOUT_HASH);
  });

  it("reproduces the golden SVG hash byte for byte", async () => {
    const projection = goldenProjection();
    const layout = await layoutGraph(projection);

    expect(hashSvg(renderSvg(projection, layout))).toBe(GOLDEN_SVG_HASH);
  });

  it("is stable across repeated full layouts", async () => {
    const projection = goldenProjection();
    const first = await layoutGraph(projection);
    const second = await layoutGraph(projection);

    expect(hashLayout(second)).toBe(hashLayout(first));
    expect(renderSvg(projection, second)).toBe(renderSvg(projection, first));
  });

  it("reuses cached coordinates byte for byte when the structure is unchanged", async () => {
    const projection = goldenProjection();
    const full = await layoutGraph(projection);
    const { layout, strategy } = await layoutIncremental(projection, full);

    expect(strategy).toBe("cached");
    expect(hashLayout(layout)).toBe(GOLDEN_LAYOUT_HASH);
    expect(renderSvg(projection, layout)).toBe(renderSvg(projection, full));
  });
});

describe("LAY-6 performance benchmark", () => {
  it("lays out and renders a 200-node graph within budget", async () => {
    const projection = largeProjection(200);

    const layoutStart = performance.now();
    const layout = await layoutGraph(projection);
    const layoutMs = performance.now() - layoutStart;

    const renderStart = performance.now();
    const svg = renderSvg(projection, layout);
    const renderMs = performance.now() - renderStart;

    expect(layout.nodes).toHaveLength(200);
    expect(svg).toContain('data-id="N200"');

    // INT-7 targets < 1 s without the model; the unit-test budget is looser
    // than the benchmark target so shared CI runners do not flake.
    expect(layoutMs).toBeLessThan(5_000);
    expect(renderMs).toBeLessThan(2_000);
  }, 30_000);
});
