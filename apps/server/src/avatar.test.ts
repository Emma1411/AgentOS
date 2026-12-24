import { describe, expect, it } from "vitest";
import { avatarUrl, isAvatar } from "./avatar.js";

describe("avatar", () => {
  it("accepte une graine ou un numéro, et rien qui modifie l'URL", () => {
    expect(avatarUrl("alice")).toBe("https://narkis.ai/api/avatar/128/alice.jpg");
    expect(avatarUrl(7)).toBe("https://narkis.ai/api/avatar?img=7&size=128");
    for (const value of ["a/b", "a?x=1", "alice\n", "", "a".repeat(65), 0, 60, 1.5, null]) expect(isAvatar(value)).toBe(false);
    for (const value of ["alice_7", "a-b", 1, 59]) expect(isAvatar(value)).toBe(true);
  });
});