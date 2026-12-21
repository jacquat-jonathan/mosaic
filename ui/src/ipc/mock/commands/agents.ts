// The mock's agent, chat, workflow (tessera), proposal and agent rule commands.

import type { RunSubject } from "../../types";
import type { commands } from "../../bindings";
import { M } from "../state";
import { emit } from "../events";
import { files, err, hash, write, checkGeneration, checkWorkflowGeneration } from "../files";
import { shownVersion, track } from "../history";
import {
  pendingWorkflows,
  mockAgents,
  checkRunOn,
  checkSubject,
  nowSeconds,
  workflowRunning,
  leaveQueue,
  startWaiting,
  seenProposal,
} from "../workflows";

export const agentsCommands = {
  agents: async () => {
    return mockAgents();
  },
  mirrorAgents: async (generation) => {
    checkGeneration(generation);
    return { written: [], removed: [], skipped: [] };
  },
  chatCheck: async () => {
    return { path: "/mock/claude", version: "mock" };
  },
  chatSend: async (message, session, context, active, agent, selectionPath, selectionText, model) => {
    const a: Record<string, unknown> = {
      message,
      session,
      context,
      active,
      agent,
      selectionPath,
      selectionText,
      model,
    };
    {
      // A canned answer, streamed, for trying the chat panel in the browser.
      const run = ++M.chatRuns;
      const target = (a.context as string[])[0] ?? "Ideas.md";
      const steps: unknown[] = [
        { kind: "started", session_id: "mock-session", mosaic: true },
        { kind: "tool", id: "t1", summary: `Read ${target.replace(/\.md$/, "")}`, path: target, writes: false },
        { kind: "tool_done", id: "t1", error: null, review: null },
        {
          kind: "text",
          text: a.agent
            ? `Running the **${a.agent}** agent.`
            : `You asked: *${String(a.message).slice(0, 80)}*.${a.selectionText ? " I also received the selected text." : ""}${a.model ? ` Model: ${a.model}.` : ""}`,
        },
        { kind: "tool", id: "t2", summary: "Edited Ideas", path: "Ideas.md", writes: true },
        { kind: "tool_done", id: "t2", error: null, review: null },
        { kind: "text", text: "Done: I added a line to [[Ideas]].\n\n- one\n- two" },
        { kind: "done", session_id: "mock-session", cost_usd: 0.0123, error: null },
      ];
      steps.forEach((event, i) => setTimeout(() => emit("chat-event", { run, event }), 250 * (i + 1)));
      return run;
    }
  },
  chatStop: async (_run) => {
    return null;
  },
  tesseraStatus: async (generation) => {
    checkWorkflowGeneration(generation);
    return {
      paused: M.tesseraPaused,
      max_chain_depth: M.tesseraMaxDepth,
      max_run_minutes: M.tesseraMaxMinutes,
      notice: M.tesseraNotice,
      agents: mockAgents().map((a) => ({
        name: a.name,
        title: a.title,
        schedule: a.schedule,
        on: a.on,
        model: a.model,
        paused: M.tesseraPausedAgents.includes(a.name),
        running: workflowRunning(a.name),
        queued: M.tesseraRuns.filter((r) => r.agent === a.name && r.status === "queued").length,
        error: a.definition_error ?? null,
      })),
      // A copy, as over IPC: a run that changes later mustn't change in a status already read. Like
      // `tessera_status`, without transcripts but with each run's failed tool calls.
      runs: structuredClone(M.tesseraRuns).map((run) => ({
        ...run,
        warnings: (run.transcript?.events ?? []).filter((e) => e.kind === "tool_done" && e.error).length,
        transcript: { events: [], truncated: false },
      })),
    };
  },
  tesseraRun: async (name, reply, generation) => {
    checkWorkflowGeneration(generation);
    const a: Record<string, unknown> = { name };
    {
      const agent = mockAgents().find((agent) => agent.name === a.name);
      if (!agent) throw err("not_found", "Agent not found");
      if (workflowRunning(agent.name)) throw err("invalid", `${agent.title} is already running`);
      const id = ++M.chatRuns;
      M.tesseraRuns.unshift({
        id,
        agent: agent.name,
        title: agent.title,
        started: Math.floor(Date.now() / 1000),
        finished: Math.floor(Date.now() / 1000),
        late: false,
        status: "done",
        answer: "Mock run completed. No files were changed.",
        transcript: {
          truncated: false,
          events: [
            { kind: "text", text: "I'll read [[Ideas]] first." },
            { kind: "tool", id: "workflow-read", summary: "Read Ideas", path: "Ideas.md", writes: false },
            { kind: "tool_done", id: "workflow-read", error: null, review: null },
            { kind: "text", text: "**Mock run completed.** No files were changed." },
          ],
        },
        error: null,
        proposals: 0,
        changes: [],
        changed_paths: [],
        proposal_ids: [],
        reply: reply ?? null,
      });
      emit("tessera-changed", {});
      return id;
    }
  },
  tesseraRunOn: async (name, chosen, reply, generation) => {
    checkWorkflowGeneration(generation);
    const agent = mockAgents().find((agent) => agent.name === name);
    if (!agent) throw err("not_found", "Agent not found");
    checkRunOn(agent, chosen);
    const subject = checkSubject(chosen);
    const same = (other: RunSubject) =>
      subject.kind === "task" && other.kind === "task"
        ? subject.id === other.id
        : JSON.stringify(subject) === JSON.stringify(other);
    const waiting = M.tesseraRuns.filter((r) => r.status === "queued");
    if (waiting.some((r) => r.agent === name && r.reply === reply && same(M.waitingSubjects.get(r.id)!)))
      throw err("invalid", "This is already waiting.");
    const id = ++M.chatRuns;
    const title = subject.kind === "task" ? subject.title! : subject.path.split("/").pop()!.replace(/\.md$/, "");
    const on = { note: "On", selection: "On selected text in", task: "On task" }[subject.kind];
    M.waitingSubjects.set(id, subject);
    M.tesseraRuns.unshift({
      id,
      agent: agent.name,
      title: agent.title,
      started: nowSeconds(),
      finished: null,
      late: false,
      status: "queued",
      trigger: `${on} ${title}`,
      chain_id: `run-${id}`,
      chain_depth: 0,
      model: agent.model,
      attempts: 0,
      answer: "",
      error: null,
      proposals: 0,
      changes: [],
      changed_paths: [],
      proposal_ids: [],
      subject: {
        kind: subject.kind,
        path: subject.kind === "task" ? null : subject.path,
        task_id: subject.kind === "task" ? subject.id : null,
        title,
      },
      reply,
    });
    startWaiting(agent.name);
    emit("tessera-changed", {});
    return { id, waiting: M.tesseraRuns.some((r) => r.id === id && r.status === "queued") };
  },
  tesseraCancelWaiting: async (id, generation) => {
    checkWorkflowGeneration(generation);
    const run = M.tesseraRuns.find((r) => r.id === id && r.status === "queued");
    if (!run) throw err("invalid", "This run has already started.");
    leaveQueue(run, { status: "cancelled", finished: nowSeconds() });
    emit("tessera-changed", {});
    return null;
  },
  tesseraTestEvent: async (name, path, generation) => {
    checkWorkflowGeneration(generation);
    const a: Record<string, unknown> = { name, path };
    {
      const agent = mockAgents().find((agent) => agent.name === a.name);
      if (!agent) throw err("not_found", "Agent not found");
      const id = ++M.chatRuns;
      M.tesseraRuns.unshift({
        id,
        agent: agent.name,
        title: agent.title,
        started: Math.floor(Date.now() / 1000),
        finished: Math.floor(Date.now() / 1000),
        late: false,
        status: "done",
        trigger: `Test · ${a.path}`,
        trigger_path: String(a.path),
        chain_id: `test-${id}`,
        chain_depth: 0,
        model: agent.model,
        attempts: 1,
        answer: "Mock event run completed.",
        error: null,
        proposals: 0,
        changes: [],
        changed_paths: [],
        proposal_ids: [],
      });
      emit("tessera-changed", {});
      return id;
    }
  },
  tesseraPauseAll: async (paused, generation) => {
    checkWorkflowGeneration(generation);
    const a: Record<string, unknown> = { paused };
    M.tesseraPaused = Boolean(a.paused);
    return null;
  },
  tesseraPauseAgent: async (name, paused, generation) => {
    checkWorkflowGeneration(generation);
    const a: Record<string, unknown> = { name, paused };
    {
      const name = String(a.name);
      const i = M.tesseraPausedAgents.indexOf(name);
      if (i >= 0) M.tesseraPausedAgents.splice(i, 1);
      if (a.paused) M.tesseraPausedAgents.push(name);
      return null;
    }
  },
  tesseraPendingApprovals: async (generation) => {
    checkWorkflowGeneration(generation);
    return pendingWorkflows();
  },
  tesseraApprove: async (items, generation) => {
    checkGeneration(generation);
    pendingWorkflows();
    const agents = mockAgents();
    const approve: [string, string][] = [];
    for (const item of items) {
      const agent = agents.find((a) => a.path === item.path);
      if (!agent) continue;
      if (hash(files.get(agent.path)?.content ?? "") !== item.hash)
        throw {
          code: "invalid",
          message: `${agent.title} changed since it was shown. Check it again before allowing it.`,
        };
      approve.push([item.path, item.hash]);
    }
    for (const [path, h] of approve) M.workflowApprovals.set(path, h);
    if (approve.length) emit("tessera-changed", {});
    return null;
  },
  tesseraSetMaxRunMinutes: async (minutes, generation) => {
    checkWorkflowGeneration(generation);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440)
      throw err("invalid", "the workflow time limit must be between 1 and 1440 minutes");
    M.tesseraMaxMinutes = minutes;
    return null;
  },
  // Like `tessera_stop`: a run in progress ends as stopped.
  tesseraTranscript: async (id, generation) => {
    checkWorkflowGeneration(generation);
    const run = M.tesseraRuns.find((r) => r.id === id);
    if (!run) throw err("invalid", "This run is unavailable.");
    return structuredClone(run.transcript ?? { events: [], truncated: false });
  },
  tesseraDismissNotice: async (generation) => {
    checkWorkflowGeneration(generation);
    M.tesseraNotice = null;
    emit("tessera-changed", {});
    return null;
  },
  tesseraStop: async (id, generation) => {
    checkWorkflowGeneration(generation);
    const run = M.tesseraRuns.find((r) => r.id === id && r.status === "running");
    if (!run) throw err("invalid", "This run isn't in progress any more.");
    Object.assign(run, { status: "stopped", finished: nowSeconds(), error: "Stopped." });
    startWaiting(run.agent);
    emit("tessera-changed", {});
    return null;
  },
  tesseraSetMaxChainDepth: async (depth, generation) => {
    checkWorkflowGeneration(generation);
    const a: Record<string, unknown> = { depth };
    M.tesseraMaxDepth = Number(a.depth);
    return null;
  },
  proposals: async (includeDecided) => {
    const a: Record<string, unknown> = { includeDecided };
    {
      const list = M.proposals
        .filter((p) => a.includeDecided || p.status === "pending")
        .map(({ content: _c, base: _b, ...p }) => ({
          ...p,
          overwrote: false,
          stale:
            p.status === "pending" && (files.has(p.path) ? hash(files.get(p.path)!.content) : null) !== p.base_hash,
        }));
      return list;
    }
  },
  proposalContent: async (id) => {
    const a: Record<string, unknown> = { id };
    const proposal = M.proposals.find((p) => p.id === a.id);
    // Like core: a proposal that doesn't exist is "not found"; a deletion's content is null.
    if (!proposal) throw err("not_found", `proposal ${a.id}`);
    return proposal.content;
  },
  proposalBase: async (id) => {
    const proposal = M.proposals.find((p) => p.id === id);
    // Like core: the file as the agent first saw it, kept while it proposes again; null for a new file.
    if (!proposal) throw err("not_found", `proposal ${id}`);
    return proposal.base;
  },
  acceptProposal: async (id, force, content, seen, generation) => {
    checkGeneration(generation);
    const p = seenProposal(id, seen);
    const current = files.has(p.path) ? hash(files.get(p.path)!.content) : null;
    if (current !== p.base_hash && !force) throw err("conflict", `file changed since it was read: ${p.path}`);
    const accepted = typeof content === "string" ? content : p.content;
    if (accepted === null) files.delete(p.path);
    else write(p.path, accepted);
    track(p.path, p.action, accepted, { source: "agent", actor: p.actor });
    Object.assign(p, { status: "accepted", reason: null, decided: Date.now() });
    return p.path;
  },
  rejectProposal: async (id, reason, seen, generation) => {
    checkGeneration(generation);
    const p = seenProposal(id, seen);
    Object.assign(p, { status: "rejected", reason: reason ?? null, decided: Date.now() });
    return null;
  },
  getAgentRules: async () => {
    return M.agentRules;
  },
  setAgentRules: async (rules, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { rules };
    M.agentRules = a.rules as typeof M.agentRules;
    return null;
  },
  aiActivity: async (_limit) => {
    return (
      M.versions
        // Like the core: what agents and the CLI changed, and each operation (a tag rename) once, by
        // its newest change.
        .filter((v) => (v.source === "agent" || v.source === "cli" || v.operation) && v.action !== "before")
        .filter(
          (v, i, all) => !v.operation || !all.slice(i + 1).some((later) => later.operation?.id === v.operation?.id),
        )
        .reverse()
        .map(shownVersion)
    );
  },
} satisfies Partial<typeof commands>;
