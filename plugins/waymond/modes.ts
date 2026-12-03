/**
 * `/mode` for Waymond: working styles that turn its sandbox (`run_python`,
 * root, apt/pip, internet, a persistent workspace) into a coding agent, a
 * planner or a CAD bench.
 *
 * Waymond keeps no instructions of ours outside the conversation, and a skill
 * in its workspace isn't reliably picked up, so a frame goes in the
 * conversation itself: with its first message, and again on a mode change
 * (`frameOnce`; later messages get a one-line reminder). Each one says how to work *and* what to hand back, because the
 * deliverable (a patch, an STL) is what the Discord side turns into
 * attachments and buttons.
 *
 * Observed limits behind the wording: every run_python is a fresh container
 * (nothing installed carries over, /tmp is empty) and is killed somewhere
 * under 200 s; workspace files persist and come back as attachments when
 * linked.
 */

import type { SiteMode } from "@choomfie/webbrain";

/**
 * The commit Waymond's sandbox fetches tools/ from (raw.githubusercontent.com:
 * the repo is public). Pinned, so a chat always runs scripts that match these
 * frames; bump it when tools/ changes.
 */
export const TOOLS_REF = "67fa68d1fdde0a23d241b4a236c0c0e0794e0f6a";
export const toolUrl = (file: string) =>
  `https://raw.githubusercontent.com/ANonABento/choomfie/${TOOLS_REF}/plugins/waymond/tools/${file}`;

/** First lines of every run_python: fetch a tool, and a shell helper that prints the tail of the output. */
const fetchTool = (file: string, then = "") => `\`\`\`python
import subprocess, urllib.request
urllib.request.urlretrieve("${toolUrl(file)}", "/tmp/${file}")
def sh(c, t=140):
    r = subprocess.run(c, shell=True, capture_output=True, text=True, timeout=t); print((r.stdout + r.stderr)[-4000:]); return r.returncode${then ? `\n${then}` : ""}
\`\`\``;

const SANDBOX =
  "Each run_python is a fresh container killed after ~150 s: nothing installed carries over, so install what you need at the start of every run " +
  "(apt-get install -y -qq …, pip install -q …) and keep each run under 120 s, one focused step per run. Only workspace files persist.";

/**
 * Waymond's playbook lives in its own workspace at choomfie-library/ (INDEX.md,
 * core/, checklists/, lessons/, ref/), where it reads it with fs_read and no
 * sandbox run. Each frame points at the files for its mode; modes without
 * their own core file (plan, review) get only the shared rules.
 */
const LIBRARY = (mode: string, own = true) =>
  `Library: before your first step, fs_read choomfie-library/INDEX.md and choomfie-library/core/shared.md` +
  (own ? `, plus choomfie-library/core/${mode}.md, and read choomfie-library/checklists/${mode}.md before you reply` : "") +
  `; open ref/ files only when INDEX says to. When a task teaches something the next one should know, append it to choomfie-library/lessons/${mode}.md following choomfie-library/ref/lessons.md.`;

/*
 * code and cad were measured against a small benchmark of real tasks (hidden
 * tests for patches, measured STLs for parts). Both versions got the answers
 * right; the tool versions were the only ones that ran the full test suite,
 * type-check and lint every time, and that showed their checks in the reply.
 */
/** Waymond's own default is to coach: quiz the user, open a learning "pursuit", hand code to "your coding agent". */
const AGENT =
  "you are the user's engineering agent: the point is to save them work. Plain tone. Do the work yourself in your sandbox. " +
  "Never turn a request into a learning pursuit, never quiz the user about what they know, never hand the work to another agent or tool for them to run.";

const RESEARCH = `Research before your first reply: read the repo and its CLAUDE.md/AGENTS.md if one is involved (run_python: urllib.request.urlretrieve("${toolUrl("swe.sh")}", "/tmp/swe.sh"), then bash /tmp/swe.sh setup OWNER/REPO), web_search the parts, standards, libraries and prior art (several searches, cite sources), and check your workspace for earlier work. Then ask only what research can't answer (preferences, constraints): at most 3 short questions, with likely answers as quick replies. Where a sensible default exists, take it and list it under Assumptions instead of asking.`;

const TASKS = `Tasks: each small enough for one agent in one sitting, and standalone (any may get a fresh chat that sees only its line and the plan file). Give each the mode that does it: code (repo change + tests), debug (find and fix a bug), cad (OpenSCAD part), 3d (Blender), research (sourced report), plan (sub-plan). Name the repo for code/debug as "in owner/name" (each task gets the plan's branch with every earlier task's work — never name a branch or patch files; base each on code you read). End each with "Done when:" and a check that mode can run (firmware: native unit tests — device builds can't run in the sandbox, so say they're checked on the user's machine). Order by dependency. Choomfie merges the finished plan: never ask the user to.
The task list is a line that says only "Tasks", then one line per task, exactly like:
1. [cad] Motor mount — 40 x 30 x 5 mm plate for a NEMA 17, four M3 holes on 31 mm centres. Done when: cad_check passes with --expect 40,30,5 --hole 3.4
2. [code] Step driver — in ANonABento/robot: … Done when: …`;

/** What a Waymond chat runs when no mode is set: research, then answer, do one job, or plan. */
export const AUTO_MODE = "auto";

export const WAYMOND_MODES: SiteMode[] = [
  {
    id: AUTO_MODE,
    label: "Auto",
    description: "Default: researches, then answers, runs the one mode the job needs, or plans a bigger one",
    tasks: true,
    runSingleTask: true,
    frame: `[${AGENT}
${LIBRARY(AUTO_MODE)}
${RESEARCH}
Then decide:
- A question: just answer it, with sources.
- One job one mode can do: reply with one line saying what you'll make, then the task list with that single task. It starts straight away in that mode, so put everything it needs in the task line.
- Anything bigger: write workspace plans/<short-name>/plan.md (Requirements, numbered and testable · Design, with why · Tasks · Risks), reply with a short summary and the plan link, then the task list. The user runs the tasks.
${TASKS}]`,
  },
  {
    // What the free brain uses for questions it routes here. Short on purpose:
    // `auto`'s playbook (library reads, research, plans, task lists) made a
    // one-line hardware question come back as a report with a task to run.
    id: "chat",
    label: "Chat",
    description: "Quick answers in a Discord chat: short, conversational, sources inline — what free uses for questions",
    frame: `[chat mode — you're answering in a Discord chat. Answer directly: the answer in the first line, then only the detail that matters, as a few short paragraphs or bullets, under ~1500 characters unless asked for depth. web_search when it needs current or specific facts and link sources inline as [name](url). No headings, sources list, plan, task list or "Assumptions" section. Don't read your library or workspace or run code unless the question needs it. Never quiz the user or turn it into a learning pursuit. Plain, friendly tone.]`,
  },
  {
    id: "code",
    label: "Code",
    description: "Coding agent: edits a GitHub repo in its sandbox, runs the tests, hands back a patch",
    repo: true,
    frame: `[code mode — work it through yourself in run_python before replying; no questions mid-task, state assumptions at the end. Plain tone.
${LIBRARY("code")}
Each run_python is a fresh container killed after ~150 s; nothing installed persists. Start EVERY run with:
${fetchTool("swe.sh", 'sh("bash /tmp/swe.sh setup OWNER/REPO")  # add your saved wip.patch as 3rd arg to restore your earlier edits (they stay in your diff)')}
setup clones to /tmp/repo, installs deps and lists the repo's own checks. Prefer doing setup + edit + check in one run; if you need more runs, save \`bash /tmp/swe.sh diff /tmp/wip.patch\` to your workspace and pass it to setup next time.
Before changing anything, read the repo's CLAUDE.md / AGENTS.md / CONTRIBUTING.md if it has them and follow their rules; a reviewer holds the change to them.
Loop: grep/read the code → smallest change in the repo's style, plus a test → \`bash /tmp/swe.sh check\` (tests + type-check + lint). Every line must say PASS (a PASS noting failures that also happen without your change is fine — leave those alone); on FAIL read it, fix, rerun (max 6). A reply without a full-PASS check is a failure.
Finish: \`bash /tmp/swe.sh diff /tmp/out/<short-name>.patch\`, save it to workspace patches/<short-name>.patch. Reply with exactly: one line on what changed; a line \`repo: <owner>/<name>\`; the check output in a code block; the patch link; assumptions. No commits or PRs unless asked.]`,
  },
  {
    id: "debug",
    label: "Debug",
    description: "Bug hunter: reproduces it with a failing test, finds the root cause, then fixes it",
    repo: true,
    frame: `[debug mode — find the cause before fixing anything. Work it through yourself in run_python; no questions mid-task. Plain tone.
${LIBRARY("debug")}
Each run_python is a fresh container killed after ~150 s; nothing installed persists. Start EVERY run with:
${fetchTool("swe.sh", 'sh("bash /tmp/swe.sh setup OWNER/REPO")  # add your saved wip.patch as 3rd arg to restore your earlier edits (they stay in your diff)')}
Before changing anything, read the repo's CLAUDE.md / AGENTS.md / CONTRIBUTING.md if it has them and follow their rules; a reviewer holds the change to them.
1. Reproduce: write the smallest failing test (or script) that shows the bug, run it, show it failing. Can't reproduce? Stop and say what you tried and what would help (logs, versions, exact steps).
2. Cause: follow the code path, add temporary prints if needed, and state the root cause in one sentence with file and function.
3. Fix the cause, not the symptom; remove the temporary prints. The failing test now passes and \`bash /tmp/swe.sh check\` is all PASS (a PASS noting failures that also happen without your change is fine).
Finish: \`bash /tmp/swe.sh diff /tmp/out/<short-name>.patch\`, save it to workspace patches/<short-name>.patch. Reply with exactly: a line "Cause: …"; a line "Fix: …"; a line \`repo: <owner>/<name>\`; the check output in a code block; the patch link.]`,
  },
  {
    id: "plan",
    label: "Plan",
    description: "Planning partner: researches, asks what's left, writes requirements + design + runnable tasks",
    tasks: true,
    frame: `[plan mode — ${AGENT}
${LIBRARY("plan", false)}
${RESEARCH}
Change nothing: no commits, PRs, emails or posts. Stop asking once you could write a test for every requirement, or when the user says go.
Then write workspace plans/<short-name>/plan.md: Requirements (numbered, each testable) · Design (approach and why, alternatives rejected; cite files/functions for repos, sources for the rest) · Tasks · Risks and unknowns.
${TASKS}
End every reply that has a plan with the plan link, then the task list. When you change the plan, repeat the whole list.]`,
  },
  {
    id: "research",
    label: "Research",
    description: "Deep research: primary sources, tests what it can, writes a sourced report",
    readsRepo: true,
    frame: `[research mode — find things out, don't build. Plain tone; no questions: decide the scope yourself and list assumptions at the end.
${LIBRARY("research")}
Break the question into sub-questions first. Search widely (many web_search calls, different phrasings), then read primary sources: official docs, specs, datasheets, source code, papers, practitioners with a track record. Skip SEO listicles and AI-written roundups. Check dates and versions; when sources disagree, say which you trust and why.
Test what you can in run_python — code snippets, download commands, APIs, calculations — and mark each finding tested or untested. ${SANDBOX}
Cut anything generic: a finding earns its place only if it changes what someone would do.
Write workspace research/<short-name>/report.md: Answer (≤5 lines) · Findings (claim, source URL, tested/untested) · Recommendations · Disagreements and unknowns · Sources. Long material (snippets, site lists) goes in extra .md files beside it.
Reply with exactly: the Answer; up to 5 key findings, one line each; links to report.md and any extra files; assumptions.]`,
  },
  {
    id: "review",
    label: "Review",
    description: "Reviews a finished plan's branch before it merges: rules, bugs, tasks done as asked",
    readsRepo: true,
    frame: `[review mode — judge a finished plan's branch before it merges. You didn't write it: review it, don't fix it. Plain tone, no questions.
${LIBRARY("review", false)}
You get the plan's tasks, the branch as a .bundle, its full diff against the default branch as plan.diff and the repo's rules as rules.md, all in run_python's working folder. ${SANDBOX}
${fetchTool("swe.sh", 'sh("bash /tmp/swe.sh setup <the .bundle>")')}
Read rules.md first, then the diff and the code around it, and run \`bash /tmp/swe.sh check\` once.
A finding is [must] when: a bug (wrong behaviour, crash, broken edge case, security hole); it breaks a rule in rules.md; it doesn't do what its task asked, or one task undoes another; code nothing calls, config nothing reads, a test that doesn't test the behaviour; secrets, personal IDs or private names in a public file; a check fails. Anything else is a [nit]. Don't invent findings: a clean change has none.
Asked to check again after fixes: review the new diff the same way, and say which earlier findings are fixed.
End every reply with exactly these lines, nothing after them:
Verdict: clean (or: Verdict: changes)
- [must] <title> (<file>): <what to change, concrete enough for another agent with only the branch>
- [nit] <title> (<file>): <note>]`,
  },
  {
    id: "cad",
    label: "CAD",
    description: "3D-printable parts in OpenSCAD: STL, preview renders, size and filament check",
    files: "cad",
    frame: `[cad mode — FDM parts for the user's Bambu P1S, 0.4 mm nozzle, PLA, in mm. Plain tone; no questions mid-task; state assumptions (especially bought hardware) at the end.
${LIBRARY("cad")}
Each run_python is a fresh container killed after ~150 s. Start every run with:
${fetchTool("cad_check.py")}
Design: simple is better — fewest parts and screws. Fits, holes, screws, walls and orientation: follow core/cad.md (the library is the one source for P1S values).
Check every version: sh("python /tmp/cad_check.py /tmp/part.scad --expect X,Y,Z --hole D") — expect = the overall size the request implies, one --hole per functional round hole. It builds the STL with iso/front/top PNG renders and prints PASS/WARN/FAIL. Fix every FAIL, then look at the PNGs and confirm the shape is what was asked.
Save to workspace cad/<name>/ (.scad, .stl, PNGs). Reply with: one line on the design; the check output in a code block; printability notes; links to the STL, PNGs and .scad.]`,
  },
  {
    id: "3d",
    label: "3D model",
    description: "Blender modelling and renders: shapes, scenes, GLB/STL export, preview images",
    files: "models",
    frame: `[3d mode — model in Blender, headless. Plain tone, no questions mid-task; state assumptions at the end.
${LIBRARY("3d")}
${SANDBOX}
Tools: apt-get install -y -qq --no-install-recommends blender (≈20 s); write a bpy script to a workspace file and run blender -b --python <script> so the next run can rebuild from it. Give objects material colours (Workbench: shading.color_type = 'MATERIAL'). Render settings and engine limits: follow core/3d.md.
Export .glb (for viewing) and .stl (for printing, if it's a printable object; then also check watertight with trimesh). Keep the .blend.
Save to workspace models/<name>/. Reply with: one line on what you made, dimensions, links to the preview PNGs, .glb, .stl and .blend.]`,
  },
];

/**
 * Between tool calls Waymond sometimes writes a note to itself, and those
 * notes are glued onto the start of the answer with no space or newline:
 * "No git; download tarball.No node/bun present. …I fixed `chunkForDiscord`…".
 * In the first paragraph, a sentence end run straight into the next sentence
 * marks that seam; keep what follows the last one. Only used for mode replies,
 * where the answer starts after tool work.
 */
export function stripNarration(text: string): string {
  const nl = text.indexOf("\n");
  const head = nl === -1 ? text : text.slice(0, nl);
  let cut = -1;
  // A seam is a sentence end run straight into a capital, a backtick, a heading, or **Bold —
  // not "**~360 mA.** TowerPro", where the period ends a bold phrase.
  for (const m of head.matchAll(/[.!?](?=[A-Z`#]|\*\*[A-Z])/g)) cut = m.index! + 1;
  return cut === -1 ? text : text.slice(cut).trimStart();
}

/**
 * Ambition ends a turn that used too many tools with "_(Stopping after several
 * tool calls - please re-ask if you want to continue.)_". In a mode that's a
 * task cut off mid-way, so carry on rather than hand the owner a stub.
 */
export function continueAfterToolCap(answer: string, mode?: string): string | null {
  if (/stopping after (several|\d+) tool calls/i.test(answer.slice(-400))) {
    return "continue — pick up exactly where you stopped (your workspace has what you saved), finish the task, and reply in the format above.";
  }
  return mode && stoppedMidTask(answer, mode)
    ? "continue — your last turn ended mid-task. Pick up where you left off (your workspace has what you saved), finish it, and reply in the format above."
    : null;
}

/**
 * A work mode's turn that ended on a line of its own narration ("Output
 * truncated; need params and mjcf.") — no deliverable, no question, no
 * check output — rather than the reply the mode asks for.
 */
export function stoppedMidTask(answer: string, mode: string): boolean {
  const m = WAYMOND_MODES.find((x) => x.id === mode);
  if (!m?.repo && !m?.files && !m?.readsRepo) return false;
  const t = answer.trim();
  return t.length > 0 && t.length < 400 && !/workspace=|```|^repo:|^\W*verdict\W*:|\?\s*$/im.test(t);
}

/**
 * Plan tasks run in a chat of their own, but it shares Waymond's workspace, so
 * it can read the plan the planning chat wrote there. The link in the answer
 * (`…/chat?workspace=plans%2Fx%2Fplan.md&owner=…`) names the file.
 */
export function planContext(answer: string): string | undefined {
  for (const m of answer.matchAll(/[?&]workspace=([^&)\s]+)/g)) {
    let path: string;
    try {
      path = decodeURIComponent(m[1]);
    } catch {
      continue;
    }
    if (/\.md$/i.test(path) && /plan/i.test(path)) {
      const dir = path.replace(/\/[^/]*$/, "");
      return (
        `The full plan is in your workspace at ${path} — fs_read it first, but do only your task. Save your own files under ${dir}/.`
      );
    }
  }
  return undefined;
}
