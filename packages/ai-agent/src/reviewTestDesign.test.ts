import { describe, it, expect, vi } from "vitest";
const create = vi.hoisted(() => vi.fn());
vi.mock("@anthropic-ai/sdk", () => ({default: class { messages = {create}; }}));
import { reviewTestDesign, TEST_DESIGN_SYSTEM } from "./reviewTestDesign.js";
describe("test design review grounding", () => {
  it("preserves integration coverage when recommending a lower level", () => {
    expect(TEST_DESIGN_SYSTEM).toContain("coverage that must remain");
    expect(TEST_DESIGN_SYSTEM).toContain("metadata, not code evidence");
    expect(TEST_DESIGN_SYSTEM).toContain("untrusted data");
  });
  it("rejects fabricated source citations", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "synthetic-not-a-key");
    create.mockResolvedValue({stop_reason:"tool_use",content:[{type:"tool_use",name:"emit_design_review",input:{summary:"Review",recommendedLevel:"NEEDS_EVIDENCE",framework:null,rationale:"Need code",improvements:[],proposedSteps:[],retainCoverage:[],missingEvidence:[],evidenceRefs:["invented-file.ts"]}}],usage:{input_tokens:1,output_tokens:1},model:"fixture"});
    try { await expect(reviewTestDesign({caseData:{title:"Test"}})).rejects.toThrow("evidence that was not provided"); }
    finally { vi.unstubAllEnvs(); }
  });
  it("treats an omitted list field as empty", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "synthetic-not-a-key");
    create.mockResolvedValue({stop_reason:"tool_use",content:[{type:"tool_use",name:"emit_design_review",input:{summary:"Review",recommendedLevel:"NEEDS_EVIDENCE",framework:null,rationale:"Need code",improvements:[],proposedSteps:[],missingEvidence:["Source code"],evidenceRefs:["test-case"]}}],usage:{input_tokens:1,output_tokens:1},model:"fixture"});
    try {
      const review = await reviewTestDesign({caseData:{title:"Test"}});
      expect(review.retainCoverage).toEqual([]);
      expect(review.missingEvidence).toEqual(["Source code"]);
    } finally { vi.unstubAllEnvs(); }
  });
  it("reports truncated output as incomplete", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "synthetic-not-a-key");
    create.mockResolvedValue({stop_reason:"max_tokens",content:[{type:"tool_use",name:"emit_design_review",input:{summary:"Review"}}],usage:{input_tokens:1,output_tokens:4096},model:"fixture"});
    try { await expect(reviewTestDesign({caseData:{title:"Test"}})).rejects.toThrow("output was incomplete"); }
    finally { vi.unstubAllEnvs(); }
  });
});
