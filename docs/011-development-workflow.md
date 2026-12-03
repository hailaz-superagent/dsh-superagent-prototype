# 011 Development workflow

This document describes how a change reaches a running deployment: branches carry the work, a checkout per branch exists only while that work is in flight, and a deployment shim is a last resort for running one Source before it lands. It builds on [006 Deployment](006-deployment.md) and [007 Architecture](007-architecture.md).

## Branches

- `main` follows the upstream repository. Open one branch per change, named after its issue or pull request, and keep the change reviewable on its own.
- A feature branch is the source of truth for its change until it is merged. Do not stack unrelated work on it.
- `integration/all-prs` merges feature branches that must run together before any of them lands. It is a local integration line, rebuilt by merging the branches it needs, not a place to develop. Resolve each conflict so both behaviors survive, and run `pnpm check` after every merge.
- Merging a feature into the integration branch does not merge it into `main`. Land each branch through its own pull request, and merge `main` into the integration branch regularly.

## One checkout per branch

A working directory has exactly one branch checked out, and `git checkout` replaces its files. A deployment runs from one checkout, with its `node_modules` and built `lib/`. Switching that checkout's branch under a running deployment breaks it, and its uncommitted local changes can be lost.

Use a worktree when you need a second branch at the same time:

```sh
git worktree add ../dsh-superagent-<topic> <branch>
cd ../dsh-superagent-<topic>
pnpm install --frozen-lockfile
```

A worktree shares the repository's objects, so it is cheap, but `node_modules` and `lib/` are its own. Keep the deployment's checkout on the branch it serves, and develop, build and test in the worktree.

Remove a worktree once its branch is merged, and only after `git status` is clean:

```sh
git worktree remove ../dsh-superagent-<topic>
git worktree prune
```

Do not remove a worktree that a running deployment uses: its sessions, logs and `stateDir` refer to the build it loaded.

## A serving checkout and a development checkout

Keep two long-lived checkouts, one per role, instead of one per feature:

- **Serving checkout.** The profile's `dsh-superagent` dependency links to this directory, and its `lib/` is what the deployment loads. Check out a `live` branch here. The branch only moves forward: it merges `main` or a verified integration branch, never carries its own commits.
- **Development checkout.** Check out the integration branch or a feature branch here, install, build and test. Nothing loads from this directory.

Update the serving checkout only from a development checkout that passed `pnpm check`:

```sh
git -C ../dsh-superagent merge --ff-only integration/all-prs
cd ../dsh-superagent
pnpm install --frozen-lockfile
pnpm build
```

Then restart the profile. If the deployment uses a deployment shim for a Source, remove the shim in the same step, so the Source does not run twice.

A hotfix follows the same rule: commit it on a feature branch, verify it there, merge it into the integration branch, and only then fast-forward the serving checkout.

## Verify a change

```sh
pnpm install --frozen-lockfile
pnpm check
```

`pnpm check` runs the typecheck, the tests and the build. The tests also enforce the documentation rules: numbered documents are consecutive from `000`, a numbered document links only to earlier numbered documents, and the module and test tables of [007 Architecture](007-architecture.md) list every file under `src/` and `tests/`. Add a new numbered document to the list in `README.md`.

## Running an unmerged Source in a deployment

A deployment loads the Sources of the bundle it has installed. To try a Source from a branch before the deployment moves to a build that contains it, use a deployment shim: a small package outside the repository that re-exports the built plugin entry.

```text
@local/dsh-superagent-<kind>-live/
  package.json     name "@local/dsh-superagent-<kind>-live", "type": "module", exports "./index.js",
                   and optionally "dsh": { "bundle": { "patch": "./cordis.patch.yml" } }
  index.js         export * from './lib/<kind>-watch.js'
  lib/             the built entry and the chunks it imports, copied from the branch's build
  node_modules     symlink to the deployment checkout's node_modules
```

Copy all of `lib/`, not only the entry: the built entry imports its chunks by relative path. Rebuild the branch and copy again after a source change; the shim does not watch anything.

Register the shim in the deployment's profile and add a row for it to the profile's patch, with `id` unique and `name` matching the package name:

```sh
dsh plugin --profile <profile> add "link:$PWD"
```

```yaml
- id: dsh-superagent-<kind>-live
  name: '@local/dsh-superagent-<kind>-live'
  disabled: false
```

The shim's plugin id differs from the bundle's, so its Source settings and Policy rows are separate from the ones the bundle would use. Keep its `allowed` list and credentials in sync while it runs.

Remove the shim as soon as the deployment runs a bundle that contains the Source: delete the patch row, remove the plugin, delete the directory, and restart the profile. Two entries for one Source start two pollers on the same account.
