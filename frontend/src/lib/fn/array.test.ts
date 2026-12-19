import { describe, expect, test } from "vitest";

import { groupBy, unique } from "./array";

describe("groupBy", () => {
  test("groups ids that collide with Object prototype members", () => {
    const grouped = groupBy(
      [
        { key: "constructor", value: 1 },
        { key: "__proto__", value: 2 },
        { key: "toString", value: 3 },
        { key: "constructor", value: 4 }
      ],
      (item) => item.key
    );

    expect(grouped["constructor"].map((item) => item.value)).toEqual([1, 4]);
    expect(grouped["__proto__"].map((item) => item.value)).toEqual([2]);
    expect(grouped["toString"].map((item) => item.value)).toEqual([3]);
  });
});

describe("unique", () => {
  test("keeps an item whose key collides with an Object prototype member", () => {
    expect(unique(["constructor", "__proto__", "toString", "constructor"])).toEqual([
      "constructor",
      "__proto__",
      "toString"
    ]);
  });

  test("keeps the first item for a key that collides with an Object prototype member", () => {
    expect(
      unique([{ id: "constructor", value: 1 }, { id: "constructor", value: 2 }], (item) => item.id)
    ).toEqual([{ id: "constructor", value: 1 }]);
  });
});
