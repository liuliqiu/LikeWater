import { describe, expect, it } from "vitest";
import { isDirectRun } from "../src/direct-run.js";

describe("isDirectRun", () => {
  it("matches POSIX dist, src and bin shim paths", () => {
    expect(isDirectRun("/usr/local/lib/node_modules/@likewater/cli/dist/index.js")).toBe(true);
    expect(isDirectRun("/home/alice/LikeWater/packages/cli/src/index.ts")).toBe(true);
    expect(isDirectRun("/usr/local/bin/likewater")).toBe(true);
  });

  it("matches Windows backslash dist, src and bin shim paths", () => {
    expect(
      isDirectRun(
        "C:\\Users\\Omar\\AppData\\Local\\pnpm\\global\\v11\\hash\\node_modules\\@likewater\\cli\\dist\\index.js",
      ),
    ).toBe(true);
    expect(isDirectRun("C:\\Users\\Omar\\LikeWater\\packages\\cli\\src\\index.ts")).toBe(true);
    expect(isDirectRun("C:\\Users\\Omar\\AppData\\Local\\pnpm\\likewater")).toBe(true);
  });

  it("does not match ordinary library files or missing argv[1]", () => {
    expect(isDirectRun(undefined)).toBe(false);
    expect(
      isDirectRun(
        "C:\\Users\\Omar\\AppData\\Local\\pnpm\\global\\v11\\hash\\node_modules\\@likewater\\cli\\dist\\other.js",
      ),
    ).toBe(false);
    expect(isDirectRun("/home/alice/LikeWater/packages/cli/dist/other.js")).toBe(false);
    expect(isDirectRun("/home/alice/LikeWater/packages/core/src/index.ts")).toBe(false);
    expect(isDirectRun("vitest")).toBe(false);
  });
});
