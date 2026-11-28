// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 UNLINEARITY <unlinearity@gmail.com>
// Source: https://github.com/UNLINEARITY/CLI-WeChat-Bridge
// This file is part of CLI-WeChat-Bridge. Modifications and derivative works
// must be released under AGPL-3.0-or-later with full source code; see
// LICENSE.txt. Network services built on it must offer source to users.
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { getSmokeCommands } from "../../scripts/smoke-global-install.mjs";

const repoRoot = path.resolve(import.meta.dir, "../..");
const read = (file: string) => fs.readFileSync(path.join(repoRoot, file), "utf8");
const packageJson = JSON.parse(read("package.json"));

describe("release package metadata", () => {
  test("keeps the root versions and command inventories aligned", () => {
    const lock = JSON.parse(read("package-lock.json"));
    const bunVersion = read("bun.lock").match(/"workspaces":\s*\{\s*"":\s*\{[\s\S]*?"version":\s*"([^"]+)"/)?.[1];
    expect(packageJson.name).toBe("cli-wechat-bridge");
    expect(lock.version).toBe(packageJson.version);
    expect(lock.packages[""].version).toBe(packageJson.version);
    expect(bunVersion).toBe(packageJson.version);
    expect(lock.packages[""].bin).toEqual(packageJson.bin);
    expect(packageJson.files).toContain("README.md");
    expect(packageJson.files).toContain("README_EN.md");
  });

  test("smokes every Claude Code channel launcher while excluding network and pairing commands", () => {
    const expected = ["wechat", "wecom", "telegram"].flatMap((channel) =>
      ["claude", "daemon"].map((adapter) => `${channel}-${adapter}`),
    ).sort();
    expect(getSmokeCommands({ ...packageJson.bin, "unknown-command": "bin/unknown.mjs" })).toEqual(expected);
    expect(expected).toHaveLength(6);
  });
});
