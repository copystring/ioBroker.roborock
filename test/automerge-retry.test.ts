import { existsSync, readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { parse } from "yaml";

const path = ".github/workflows/retry-automerge.yml";
const workflow = existsSync(path) && parse(readFileSync(path, "utf8"));
const repo = { owner: "copystring", repo: "ioBroker.roborock" };
const source = { full_name: "copystring/ioBroker.roborock" };
const bot = { login: "dependabot[bot]" };

function fixture() {
	const run = {
		id: 11, event: "pull_request", actor: bot, head_repository: source, head_sha: "abc", head_branch: "dependabot/npm",
		path: ".github/workflows/test-and-release.yml", pull_requests: [{ number: 1532 }],
		run_attempt: 3, status: "completed", conclusion: "success",
	};
	const merge = { ...run, id: 22, path: ".github/workflows/automerge-dependabot.yml", run_attempt: 1, conclusion: "failure" };
	const pr = {
		number: 1532, state: "open", draft: false, user: bot, body: "Update", base: { ref: "main" },
		head: { sha: "abc", ref: "dependabot/npm", repo: source },
	};
	return { run, ciRuns: [{ ...run }], runs: [merge], pr };
}

async function replay({ run, ciRuns, runs, pr }: ReturnType<typeof fixture>) {
	const request = vi.fn();
	const actions = {
		listWorkflowRuns: async (params: { workflow_id: string }) => {
			const ci = params.workflow_id === "test-and-release.yml";
			expect(params).toEqual({ ...repo, event: "pull_request", head_sha: "abc",
				workflow_id: ci ? "test-and-release.yml" : "automerge-dependabot.yml" });
			const matches = ci ? ciRuns : runs;
			return { data: { total_count: matches.length, workflow_runs: matches } };
		},
	};
	const pulls = { get: async (params: unknown) => {
		expect(params).toEqual({ ...repo, pull_number: 1532 });
		return { data: pr };
	} };
	const github = { request, rest: { actions, pulls } };
	const script = workflow.jobs.retry.steps[0].with.script;
	await new Function("github", "context", `return (async () => {${script}})()`)(github, { repo, payload: { workflow_run: run } });
	return request.mock.calls;
}

it("rechecks #1532 after a successful third CI attempt, never merging directly", async () => {
	expect(workflow?.on?.workflow_run).toEqual({ workflows: ["Test and Release"], types: ["completed"] });
	expect(workflow.jobs.retry.permissions).toEqual({ actions: "write", "pull-requests": "read" });
	expect(await replay(fixture())).toEqual([["POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs", { ...repo, run_id: 22 }]]);
});

const exclusions: Record<string, (f: ReturnType<typeof fixture>) => void> = {
	"already retried merge": f => f.runs[0].run_attempt++,
	"second CI run on same SHA": f => f.ciRuns.push({ ...f.run, id: 33 }),
	"replaced CI run": f => f.ciRuns[0].id = 33,
	"first attempt": f => { f.run.run_attempt = f.ciRuns[0].run_attempt = 1; },
	"failed CI": f => f.run.conclusion = "failure",
	"push": f => f.run.event = "push",
	"other workflow": f => f.run.path = "other.yml",
	"superseded attempt": f => f.ciRuns[0].run_attempt++,
	"missing PR": f => f.run.pull_requests = [],
	"fork": f => f.pr.head.repo = { full_name: "fork/repo" },
	"new commit": f => f.pr.head.sha = "def",
	"human PR": f => f.pr.user = { login: "human" },
	"closed PR": f => f.pr.state = "closed",
	"draft": f => f.pr.draft = true,
	"other base": f => f.pr.base.ref = "dev",
	"late opt-out": f => f.pr.body = "<!-- automerge: no -->",
	"text opt-out": f => f.pr.body = "DO NOT AUTOMERGE",
	"ambiguous runs": f => f.runs.push(f.runs[0]),
	"unrelated PR": f => f.runs[0].pull_requests = [{ number: 99 }],
	"other SHA": f => f.runs[0].head_sha = "def",
	"other actor": f => f.runs[0].actor = { login: "human" },
	"in progress": f => f.runs[0].status = "in_progress",
	"already passed": f => f.runs[0].conclusion = "success",
};
for (const [name, change] of Object.entries(exclusions)) {
	it(`does not retry: ${name}`, async () => {
		const f = fixture();
		change(f);
		expect(await replay(f)).toEqual([]);
	});
}
