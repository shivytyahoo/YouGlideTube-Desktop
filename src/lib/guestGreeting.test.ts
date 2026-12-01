import { describe, expect, it } from "vitest";
import { guestGreetingPart } from "./guestGreeting";

describe("guestGreetingPart", () => {
  it("follows Android's hour bands", () => {
    expect(guestGreetingPart(4)).toBe("night");
    expect(guestGreetingPart(5)).toBe("morning");
    expect(guestGreetingPart(10)).toBe("morning");
    expect(guestGreetingPart(11)).toBe("afternoon");
    expect(guestGreetingPart(16)).toBe("afternoon");
    expect(guestGreetingPart(17)).toBe("evening");
    expect(guestGreetingPart(21)).toBe("evening");
    expect(guestGreetingPart(22)).toBe("night");
    expect(guestGreetingPart(0)).toBe("night");
  });
});
