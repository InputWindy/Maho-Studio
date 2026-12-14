# AGENTS.md — any AI agent entering this repository reads this first

> This file is the entry contract for **every agent and every dispatched executor** (including
> sub-agents). Read [`docs/PROGRAMMABLE_GAME_PIPELINE_ARCHITECTURE.md`](docs/PROGRAMMABLE_GAME_PIPELINE_ARCHITECTURE.md)
> before writing your first line of code. There are no "this time it's different" exemptions.
>
> **开发专项能力前必读[专项能力开发范式](docs/SPECIALTY_DEVELOPMENT.md)。** 新开与接手的专项均须遵守下方 R0.1。

---

## 一、The engine boundary (read this before anything else)

**`engine/` is a git submodule. It is a READ-ONLY dependency. Never edit anything inside it.**

MahoStudio and Maho Engine are **two repositories developed in parallel**. They have separate red
lines, separate build systems and separate release rhythms. This repository consumes the engine; it
does not host it.

| | Where | What you may do |
|---|---|---|
| **Engine development** | the engine repository's own checkout (`Maho`, a sibling of this repository), on **`master`** | iterate, build, test, commit, push on `master`; when a milestone is verified, merge `master` into **`release`** and push `release` |
| **Engine consumption** | `engine/` — the submodule inside this repository, tracking **`release`** | **read only**; `git submodule update --remote engine` to pull the latest published `release` |

Moving the engine forward is a three-step ritual, always in this order:

```powershell
# 1. iterate on the engine in ITS OWN working copy on `master`, not here
#    ... edit, build all 5 presets, run MahoSandbox, commit & push `master` ...
#    When a milestone is ready for MahoStudio, merge `master` -> `release` and push `release`:
#    git checkout release && git merge --ff-only master && git push origin release && git checkout master

# 2. bring this repository's pointer up to the pushed `release` branch
git submodule update --remote engine

# 3. commit the new gitlink (the pointer IS the change; no engine file appears in this diff)
git add engine
git commit -m "chore: advance the engine submodule to <short-hash>"
```

**Why the rule exists.** A submodule pins *which engine commit this pipeline was verified against* as a
single 40-bit gitlink. Editing inside `engine/` produces a dirty submodule: the pointer no longer
describes what is on disk, `git status` in this repository cannot see the difference, and the next
person to clone gets something this repository never tested. A change made there is a change that ships
with no review, no engine build, and no MahoSandbox run behind it.

**What the engine must NOT gain from this repository.** Nothing in `src/`, `plugins/`, `skills/` or
`docs/` reads `engine/` by path. The engine is reached through the backend contract
(`src/backends/backend_contract.mjs`), never through a filesystem path — which is why a clone without the
submodule initialised still runs all 327 tests and every CLI command.

---

## 二、R0: build it to last

> **Never write disposable patch code just to close a task today.**
> **Every line must be settled once, so it is never torn down and rewritten.**
> **Anchor the design on the end state — do not take the shortcut and then pay for it twice.**

### Five questions you must be able to answer before you commit

1. Does this hold under **any scene / any viewpoint / any light count / any resolution**? The answer may
   not depend on "this screenshot / this level / this camera".
2. Does it have an **industrial precedent**? Name the reference implementation and where it lives, or
   name the established general technique.
3. Is it settled in the **correct layer**? Neutral mechanism in `src/core/`; format specifics in
   `plugins/<plugin>/`; project data belongs to the project, not to this repository.
4. Is it **implementing the end effect, or bypassing it**? A clamp, a magic constant or a special case
   that hides a missing mechanism is a failure, not a fix.
5. If someone deleted it tomorrow and rewrote it, would they be forced down the same path? If yes, it
   should have been built that way the first time — it is debt, not an asset.

### Explicitly forbidden

- a fallback invented for one screenshot;
- retuning a misunderstood parameter until the picture "looks right";
- writing an approximation beside an existing correct mechanism instead of using it;
- a temporary switch, environment variable or special case as a fix (a diagnostic must be marked
  `DIAGNOSTIC-ONLY` and removed in the same round);
- "it will be rewritten anyway" as an excuse.

---

## R0.1　专项能力必须先亲自生产，再复盘，最后决定是否训练

1. 专项负责人先用获准的工具亲自完成多个有实质差异的真实任务，独立复核作品质量。记录操作、判断、耗时、失败和返工。项目探索不受预设算子或评分表限制。
2. 按[复盘提纲](docs/SPECIALTY_DEVELOPMENT.md)逐项说明哪些交给确定性程序、哪些值得评估小模型、哪些由主创保留。技术分数不得替代艺术验收。缺能力时保留反例并挂起相关步骤。
3. 提交复盘报告，程序化和训练分别审议。程序化获准后才固化通用算子。先比较免训练方案，训练必要性与范围未经明确批准，不得建设专项训练集、生成监督标签或开训。允许结论为无需训练。
4. 已经提前设计插件或准备训练的专项，从首个缺失步骤补起。保留探索成果，禁止倒推或补造证据。规则约束专项开发流程，不向调度核心增加领域逻辑。

## 三、Working method (fixed)

1. **Distil, then design, then code.** A mature industrial approach is distilled into a document before
   anyone designs around it; never invent an architecture from memory.
2. **Reuse the hard maths.** GGX / spherical harmonics / octahedral encoding / reverse-Z / SDF / HZB /
   TAA clamping / BVH / bit packing are ported from a proven implementation with the source recorded, not
   hand-rolled into a fragile approximation.
3. **The architect designs and accepts; executors implement and build.** An architecture-level context
   does not write implementation code and does not run the full build matrix itself.
4. **Acceptance is independently measured.** Never trust an executor's own report — walk the source,
   check the boundary, run the real binary, read the real numbers.

---

## 四、Hard red lines

| # | Rule |
|---|---|
| R1 | **`engine/` is read-only.** Engine changes happen in the engine's own checkout; this repository only moves the gitlink. |
| R2 | **Zero third-party dependencies.** No `node_modules`, no `npm install`. Node 24 built-ins only. |
| R3 | **Zero engine vocabulary in the neutral layer.** `src/core/` and `src/operators/` may not name a vendor, a file format or an engine concept. Those live in `plugins/` and `src/backends/`. |
| R4 | **The frozen IRs are closed.** `src/core/ir_schemas.mjs` is the single schema authority; a change there is a contract change and needs a version decision, not an edit. |
| R5 | **UTF-8 without BOM; LF only** in the working tree (`.gitattributes` enforces it on every platform). |
| R6 | **Zero machine absolute paths** in any delivered file. |
| R7 | Classification fields end in **`Type`**; the competing suffix is forbidden in code, comments and docs. |
| R8 | **No `#pragma`-style suppressions, no skipped tests, no weakened assertions.** A red test is a finding, not an obstacle. |
| R9 | **No `git commit` from inside an executor.** Every commit goes through `/git-commit-sanitized`. |
| R10 | **The pipeline core is stateless.** Compilation returns bytes; the project owns the cache and the files. |

---

## 五、Verification

```powershell
npm run check                       # every delivered module parses
npm test                            # recursive suite, zero failures, zero skipped, zero empty test files
npm run verify:workflow -- --out-dir ./Saved/review  # independent native evidence, new directory
```

Use Node 24 and set `MAHO_BLENDER_DIR` to the approved Blender installation for full acceptance.
A blocked tool is not a successful native verification. The [architecture checks](docs/work-orders/architecture/README.md)
are part of the recursive suite and can also run separately with `npm run test:architecture`.

A change is not done when the tests that cover it pass. It is done when the **whole** suite passes on a
**fresh clone** — including the delivery inventory, the line-ending check and the banned-suffix sweep.
Those checks exist because each of them has caught a real defect that unit tests could not see.
