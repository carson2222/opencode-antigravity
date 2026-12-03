import { afterAll, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { secretFiles } from "../src/secrets.ts"

const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "opencode-antigravity-secrets-")))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const touch = (...parts: string[]) => {
  const file = path.join(dir, ...parts)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, "DUMMY=not-a-secret\n")
  return file
}

test("finds secret files in nested folders, repos and build output, and symlink targets, skipping templates and dependencies", async () => {
  const found = [
    touch("repo", ".env"),
    touch("repo", "sub", ".env.local"),
    touch("repo", ".next", "standalone", ".env.production"),
    touch("repo", "child", "server.key"),
    touch("repo", "worktrees", "a", "credentials.prod.json"),
    touch("shared", "id_rsa"),
    touch("outside", "shared.txt"),
    path.join(dir, "repo", ".env.shared"),
  ]
  symlinkSync(path.join(dir, "outside", "shared.txt"), path.join(dir, "repo", ".env.shared"))
  touch("repo", ".env.example")
  touch("repo", "README.md")
  touch("repo", "node_modules", "pkg", ".env")
  touch("repo", "child", ".git", "hooks.pem")
  expect(await secretFiles([path.join(dir, "repo"), path.join(dir, "shared")])).toEqual(found.sort())
})

test("a tree too big to scan fails instead of running with secrets unchecked", async () => {
  touch("big", "a", "b", "c")
  await expect(secretFiles([path.join(dir, "big")], 2)).rejects.toThrow(/^Over 2 folders to scan for secret files/)
})

test("a folder that can be entered but not listed fails, since its files could still be read by name", async () => {
  const hidden = path.dirname(touch("hidden", "inner", ".env"))
  chmodSync(hidden, 0o111)
  try {
    await expect(secretFiles([path.join(dir, "hidden")])).rejects.toThrow(/^Can't list .*inner to check it for secret files/)
  } finally {
    chmodSync(hidden, 0o755)
  }
})
