import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getDefaultStandingContext } from "../shared/persona.js";
import { OwnerPromptStore } from "../server/owner-prompt.js";

describe("public release defaults", () => {
  it("ships an example persona and an empty initial memory", () => {
    const config = new URL("../config/", import.meta.url);
    expect(readFileSync(new URL("persona/sumoer.md", config), "utf8")).toContain("示例人设");
    expect(readFileSync(new URL("persona/sumoer.md", config), "utf8")).toContain("语音陪伴助手");
    expect(readFileSync(new URL("memory/initial-memory.txt", config), "utf8")).toBe("");
    const owner = new OwnerPromptStore({ getState: () => undefined, setState: () => { throw new Error("unexpected write"); } });
    expect(owner.read()).toMatchObject({ text: "", locked: false, ownerConfigured: false });
    expect(getDefaultStandingContext().relationship).toContain("尊重用户设定");
  });
});
