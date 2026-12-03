import { constants } from "node:fs"
import { access, readdir, realpath } from "node:fs/promises"
import path from "node:path"

const SKIP = new Set(["node_modules", ".git", "Pods", "DerivedData"])
const SECRET =
  /^(?:\.env(?:\..*)?|.*\.(?:pem|key|p8|p12|pfx|keystore|jks|tfvars)|id_rsa.*|id_ed25519.*|\.npmrc|\.netrc|credentials.*\.json|service-account.*\.json)$/i
const TEMPLATE = /\.(?:example|sample|template)$/i

export const SCAN_LIMIT = 100_000

const traversable = (dir: string) => access(dir, constants.X_OK).then(() => true, () => false)

/**
 * Every secret-shaped file under `roots`, and the target of each one that is a symlink, as absolute paths. agy's
 * `read_file` ignores .gitignore and its deny rules match exact paths only, so each file is denied by name.
 */
export async function secretFiles(roots: readonly string[], limit = SCAN_LIMIT) {
  const found = new Set<string>()
  let folders = 0
  const walk = async (dir: string): Promise<void> => {
    if (++folders > limit)
      throw new Error(
        `Over ${limit.toLocaleString("en-US")} folders to scan for secret files under ${roots.join(", ")}. Start OpenCode in a smaller project directory.`,
      )
    const entries = await readdir(dir, { withFileTypes: true }).catch(async () => {
      if (await traversable(dir))
        throw new Error(`Can't list ${dir} to check it for secret files, though files in it can be opened by name. Make it readable.`)
      return []
    })
    await Promise.all(
      entries.map(async (entry) => {
        const file = path.join(dir, entry.name)
        if (entry.isDirectory()) return SKIP.has(entry.name) ? undefined : walk(file)
        if (!SECRET.test(entry.name) || TEMPLATE.test(entry.name)) return
        found.add(file)
        if (!entry.isSymbolicLink()) return
        const target = await realpath(file).catch(() => undefined)
        if (target) found.add(target)
      }),
    )
  }
  await Promise.all([...new Set(roots)].map(walk))
  return [...found].sort()
}
