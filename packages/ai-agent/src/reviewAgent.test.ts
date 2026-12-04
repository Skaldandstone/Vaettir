import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it, vi } from "vitest";
import { captureAiUsage } from "./tracing.js";
import { runReviewAgent } from "./reviewAgent.js";

const call = (name: string, input: unknown = {}, id = name) => ({ type: "tool_use", name, input, id });
const response = (content: unknown[], stop_reason = "tool_use") => ({ content, stop_reason, usage: { input_tokens: 10, output_tokens: 5 }, model: "fixture" });
function fixture() {
  const create = vi.fn();
  const validate = vi.fn((value: unknown) => { if (!(value as { valid?: boolean })?.valid) throw Error("private validation failure"); return value; });
  const options = { operation: "syntheticReview", client: { messages: { create } } as unknown as Anthropic,
    context: { cases: [{ id: "case-1", title: "Approved synthetic case" }] }, validate,
    request: { model: "fixture", max_tokens: 100, system: "Synthetic review only", messages: [{ role: "user", content: "Approved snapshot" }],
      tools: [{ name: "propose", description: "Return a draft", input_schema: { type: "object", properties: { valid: { type: "boolean" } } } }] } as Anthropic.MessageCreateParamsNonStreaming };
  return { create, validate, options };
}

describe("reviewed agent execution", () => {
  it("inspects approved evidence, checks and repairs a proposal, and meters every turn", async () => {
    const f = fixture();
    f.create.mockResolvedValueOnce(response([call("inspect_context", { section: "cases" })]))
      .mockResolvedValueOnce(response([call("check_proposal", { valid: false }, "check-1")]))
      .mockResolvedValueOnce(response([call("check_proposal", { valid: true }, "check-2")]))
      .mockResolvedValueOnce(response([call("propose", { valid: true })]));
    const { result, usage } = await captureAiUsage(() => runReviewAgent(f.options));
    expect(result.content[0]).toMatchObject({ name: "propose", input: { valid: true } });
    expect(usage).toMatchObject({ calls: 4, inputTokens: 40, outputTokens: 20 });
    const requests = f.create.mock.calls.map(c => c[0]);
    expect(requests[0].tools.map((t: { name: string }) => t.name)).toEqual(["propose", "inspect_context", "check_proposal"]);
    expect(JSON.stringify(requests[2].messages)).not.toContain("private validation failure");
    expect(JSON.stringify(requests[1].messages)).toContain("Approved synthetic case");
    expect(f.options.request.messages).toHaveLength(1);
  });
  it("refuses a whole batch containing an apply tool before checking any proposal", async () => {
    const f = fixture(); f.create.mockResolvedValue(response([call("check_proposal", { valid: true }), call("apply_changes")]));
    await expect(runReviewAgent(f.options)).rejects.toThrow("unavailable");
    expect(f.validate).not.toHaveBeenCalled();
  });
  it("refuses unknown scope, repeated calls, mixed final actions and invalid final evidence", async () => {
    for (const content of [
      [call("inspect_context", { section: "another-tenant" })],
      [call("inspect_context", { section: "cases" }), call("inspect_context", { section: "cases" })],
      [call("propose", { valid: true }), call("inspect_context", { section: "cases" })],
      [call("propose", { valid: false })],
    ]) {
      const f = fixture(); f.create.mockResolvedValue(response(content));
      await expect(runReviewAgent(f.options)).rejects.toThrow();
      expect(f.create).toHaveBeenCalledTimes(1);
    }
  });
  it("bounds model turns, tool calls and cumulative output tokens without automatic retries", async () => {
    const f = fixture(); let n = 0;
    f.create.mockImplementation(async () => response([call("inspect_context", { section: "cases" }, String(++n))]));
    await expect(runReviewAgent(f.options)).rejects.toThrow("budget"); expect(f.create).toHaveBeenCalledTimes(4);
    const g = fixture(); g.create.mockResolvedValue(response(Array.from({ length: 9 }, (_, i) => call("inspect_context", { section: "cases" }, String(i)))));
    await expect(runReviewAgent(g.options)).rejects.toThrow("budget"); expect(g.create).toHaveBeenCalledTimes(1);
    const h = fixture(); h.create.mockResolvedValue({ ...response([call("inspect_context", { section: "cases" })]), usage: { input_tokens: 10, output_tokens: 2148 } });
    await expect(runReviewAgent(h.options)).rejects.toThrow("budget"); expect(h.create).toHaveBeenCalledTimes(1);
  });
  it("never accepts truncated, refused or unstructured output as a finished review", async () => {
    for (const stop of ["max_tokens", "refusal", "end_turn", "pause_turn"]) {
      const f = fixture(); f.create.mockResolvedValue(response([call("propose", { valid: true })], stop));
      await expect(runReviewAgent(f.options)).rejects.toThrow(); expect(f.validate).not.toHaveBeenCalled();
    }
  });
  it("honors cancellation before making any provider request", async () => {
    const f = fixture(), controller = new AbortController(); controller.abort();
    await expect(runReviewAgent({ ...f.options, signal: controller.signal })).rejects.toThrow();
    expect(f.create).not.toHaveBeenCalled();
  });
});
