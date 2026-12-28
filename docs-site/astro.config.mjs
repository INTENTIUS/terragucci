// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import rego from './src/rego-grammar.mjs';

// expressive-code renders each code line as its own block element with no
// newline between them, so text extracted from the page (an agent, a reader
// mode, a copy of the selection) runs lines together. A newline text node as the
// last child of each line fixes that. The line is a grid, which does not render a
// whitespace-only text child, so nothing changes on screen. Between the lines,
// inside the <pre>, the same node would render as a blank line.
const newlinesBetweenLines = {
	name: 'newlines-between-lines',
	hooks: {
		postprocessRenderedBlock: ({ renderData }) => {
			const visit = (node) => {
				if (!node.children) return;
				const lines = node.children.filter((c) => c.type === 'element' && (c.properties?.className ?? []).includes('ec-line'));
				for (const line of lines.slice(0, -1)) {
					// A blank line already carries its own newline.
					const code = line.children.find((c) => c.type === 'element');
					if (code && !code.children.some((c) => c.type === 'element')) continue;
					line.children.push({ type: 'text', value: '\n' });
				}
				node.children.forEach(visit);
			};
			visit(renderData.blockAst);
		},
	},
};

// Published under the org domain at /terragucci, the same shape fountain-ops
// and loomster use. `base` has to match or every internal link 404s on Pages.
export default defineConfig({
	site: 'https://intentius.io',
	base: '/terragucci',
	// Pages that moved keep their old address.
	redirects: {
		'/getting-started/overview': '/terragucci/getting-started/',
		'/getting-started/binaries': '/terragucci/guides/use-a-binary/',
		'/getting-started/config': '/terragucci/reference/config/',
		'/status': '/terragucci/',
		'/reference/validation': '/terragucci/',
		'/guides/move-apply-to-fountain': '/terragucci/reference/runtimes/',
		'/guides/apply-on-your-own-machine': '/terragucci/guides/choose-where-applies-run/',
		'/guides/agent-explain-a-plan': '/terragucci/reference/responses/',
		'/guides/agent-drift-fixes': '/terragucci/guides/turn-on-drift-checks/',
		'/guides/add-to-github': '/terragucci/guides/add-to-a-repo/',
		'/guides/keep-reports-in-s3': '/terragucci/guides/keep-reports-in-a-bucket/',
		'/guides/add-to-gitlab': '/terragucci/guides/add-to-a-repo/',
		'/guides/add-to-forgejo': '/terragucci/guides/add-to-a-repo/',
		'/concepts/locking-per-resource': '/terragucci/concepts/locking-and-staleness/',
	},
	integrations: [
		starlight({
			title: 'terragucci',
			// The taco: the logo beside the title, the favicons, and the square 160 px taco a shared link shows (LinkedIn, Slack, X).
			logo: { src: './src/assets/brand/taco.svg', alt: '' },
			favicon: '/favicon.svg',
			head: [
				{ tag: 'link', attrs: { rel: 'icon', href: '/terragucci/favicon.ico', sizes: '32x32' } },
				{ tag: 'link', attrs: { rel: 'apple-touch-icon', href: '/terragucci/apple-touch-icon.png' } },
				{ tag: 'meta', attrs: { property: 'og:image', content: 'https://intentius.io/terragucci/taco-share.png' } },
				{ tag: 'meta', attrs: { property: 'og:image:width', content: '400' } },
				{ tag: 'meta', attrs: { property: 'og:image:height', content: '400' } },
				{ tag: 'meta', attrs: { property: 'og:image:alt', content: 'The terragucci taco: a pixel-art taco with a diamond in it' } },
				{ tag: 'meta', attrs: { name: 'twitter:card', content: 'summary' } },
				{ tag: 'meta', attrs: { name: 'twitter:image', content: 'https://intentius.io/terragucci/taco-share.png' } },
			],
			expressiveCode: { plugins: [newlinesBetweenLines], shiki: { langs: [rego] } },
			customCss: ['./src/styles/terragucci.css'],
			// The title gets a "Copy page as Markdown" button, an llms.txt pointer and
			// the page's agent prompt. The footer adds the tutorial step and a small taco.
			// The head adds PostHog page analytics when the build has PUBLIC_POSTHOG_KEY.
			components: {
				Head: './src/components/Head.astro',
				PageTitle: './src/components/PageTitle.astro',
				Footer: './src/components/Footer.astro',
				SocialIcons: './src/components/SocialIcons.astro',
				SiteTitle: './src/components/SiteTitle.astro',
				ThemeProvider: './src/components/ThemeProvider.astro',
				ThemeSelect: './src/components/ThemeSelect.astro',
			},
			description: 'Terraform ops and governance.',
			social: [
				{ icon: 'github', label: 'GitHub', href: 'https://github.com/INTENTIUS/terragucci' },
			],
			editLink: {
				baseUrl: 'https://github.com/INTENTIUS/terragucci/edit/main/docs-site/',
			},
			// Your setup comes first: a page per repo shape, binary and role, the pages
			// for people leaving another tool, and the proof. The guides then follow
			// what the reader is doing. Every group starts collapsed; the current page's
			// group opens.
			sidebar: [
				{
					label: 'Start here',
					collapsed: true,
					items: [
						{ label: 'Get your first plan note', slug: 'getting-started' },
						{ label: 'Architecture', slug: 'concepts/how-it-works' },
					],
				},
				{
					label: 'Tutorial',
					collapsed: true,
					items: [{ autogenerate: { directory: 'tutorial' } }],
				},
				{
					label: 'Your setup',
					collapsed: true,
					items: [{ autogenerate: { directory: 'for' } }],
				},
				{
					label: 'With your platform',
					collapsed: true,
					items: [
						{ label: 'Atlantis or OpenTaco', slug: 'guides/coming-from-atlantis-or-opentaco' },
						{ label: 'HCP Terraform, Scalr or OTF', slug: 'guides/coming-from-hcp-terraform-scalr-or-otf' },
						{ label: 'Spacelift or env zero', slug: 'guides/coming-from-spacelift-or-env-zero' },
						{ label: 'Terragrunt Scale', link: '/guides/use-terragrunt/#terragrunt-scale' },
					],
				},
				{
					label: 'How-to guides',
					collapsed: true,
					items: [
						{ label: 'Add terragucci to a repo', slug: 'guides/add-to-a-repo' },
						{
							label: 'Ship changes',
							collapsed: true,
							items: [
								{ label: 'Approve a waiting wave', slug: 'guides/approve-a-wave' },
								{ label: 'Run without approvals', slug: 'guides/run-without-approvals' },
								{ label: 'Fix a refused wave', slug: 'guides/fix-a-refused-wave' },
								{ label: 'Approvals runbook', slug: 'guides/approvals-runbook' },
								{ label: 'Roll out a new module version', slug: 'guides/roll-out-a-module-version' },
								{ label: 'Publish your modules', slug: 'guides/publish-modules' },
								{ label: 'Upgrade terragucci', slug: 'guides/upgrade-terragucci' },
								{ label: 'Re-plan from a comment', slug: 'guides/re-plan-from-a-comment' },
								{ label: 'Apply a pull request before it merges', slug: 'guides/apply-before-merge' },
								{ label: 'Move resources between roots', slug: 'guides/move-resources-between-roots' },
								{ label: 'Release a state lock a killed job left', slug: 'guides/release-a-state-lock' },
								{ label: 'Ephemeral environments per pull request', slug: 'guides/ephemeral-environments' },
								{ label: 'Request an app from a template', slug: 'guides/request-an-app' },
								{ label: 'Run a day-2 action', slug: 'guides/run-a-day-2-action' },
								{ label: 'Choose when to apply', slug: 'guides/choose-when-to-apply' },
								{ label: 'Promote a release through environments', slug: 'guides/promote-a-release' },
							],
						},
						{
							// The Kubernetes guide is a draft; it gets its line here when it leaves draft.
							label: 'Where applies run',
							collapsed: true,
							items: [
								{ label: 'Choose where applies run', slug: 'guides/choose-where-applies-run' },
								{ label: 'Apply on a Fly Machine', slug: 'guides/apply-on-a-fly-machine' },
								{ label: 'Apply on AWS CodeBuild', slug: 'guides/apply-on-aws-codebuild' },
							],
						},
						{
							label: 'Policy and audit',
							collapsed: true,
							items: [
								{ label: 'Write a policy', slug: 'guides/write-a-policy' },
								{ label: 'One policy check, three languages', slug: 'guides/policy-three-ways' },
								{ label: 'Read the audit trail', slug: 'guides/read-the-audit-trail' },
								{ label: 'Lock roots to a pull request', slug: 'guides/lock-roots' },
								{ label: 'Handle secrets', slug: 'guides/keep-secrets-out-of-notes' },
								{ label: 'Keep each environment\'s roles to its own state', slug: 'guides/scope-state-access' },
								{ label: 'Separate environments', slug: 'guides/separate-environments' },
							],
						},
						{
							label: 'Watch and keep',
							collapsed: true,
							items: [
								{ label: 'Estate views', slug: 'guides/estate-views' },
								{ label: 'Read the run view', slug: 'guides/read-the-run-view' },
								{ label: 'Turn on drift checks', slug: 'guides/turn-on-drift-checks' },
								{ label: 'Keep reports in a bucket', slug: 'guides/keep-reports-in-a-bucket' },
								{ label: 'See every project in one page', slug: 'guides/see-every-project' },
								{ label: 'See your estate in behold', slug: 'guides/see-your-estate-in-behold' },
								{ label: 'Find the state version an apply left', slug: 'guides/find-a-state-version' },
								{ label: 'Export a state version', slug: 'guides/export-a-state-version' },
								{ label: 'Track the roots that read other roots\' state', slug: 'guides/track-cross-state-edges' },
								{ label: 'Query the estate', slug: 'guides/query-with-sql' },
								{ label: 'Send traces and metrics', slug: 'guides/send-traces-and-metrics' },
								{ label: 'Watch a choudoufu wave apply', slug: 'guides/watch-a-choudoufu-wave' },
							],
						},
						{
							label: 'Your repo shape',
							collapsed: true,
							items: [
								{ label: 'Choose your binary', slug: 'guides/use-a-binary' },
								{ label: 'Use Terragrunt', slug: 'guides/use-terragrunt' },
								{ label: 'Use Atmos', slug: 'guides/use-atmos' },
								{ label: 'Use Terramate', slug: 'guides/use-terramate' },
								{ label: 'Plan CDK Terrain stacks', slug: 'guides/plan-cdk-terrain-stacks' },
								{ label: 'Generate backend and provider files', slug: 'guides/generate-root-files' },
								{ label: 'Run hooks around a stage', slug: 'guides/run-steps' },
								{ label: 'Run your pre-commit hooks in CI', slug: 'guides/run-pre-commit-hooks' },
							],
						},
						{
							label: 'Many repos',
							collapsed: true,
							items: [
								{ label: 'Govern many repos from one place', slug: 'guides/govern-many-repos' },
								{ label: 'Read terragucci\'s trust with Terraform', slug: 'guides/manage-the-control-repo-with-terraform' },
							],
						},
						{
							label: 'Integrations',
							collapsed: true,
							items: [
								{ label: 'Tell a chat channel when a wave stops', slug: 'guides/notify-a-chat-channel' },
								{ label: 'Approve from Slack and Teams', slug: 'guides/approve-from-chat' },
								{ label: 'Estimate the cost of a change', slug: 'guides/estimate-cost' },
							],
						},
						{
							label: 'With a coding agent',
							collapsed: true,
							items: [
								{ label: 'Set up with a coding agent', slug: 'getting-started/agents' },
								{ label: 'Have an agent summarize a refused wave', slug: 'guides/agent-refused-wave' },
								{ label: 'Read the estate over MCP', slug: 'guides/agent-read-over-mcp' },
								{ label: 'Have an agent propose a change over MCP', slug: 'guides/agent-propose-over-mcp' },
								{ label: 'Have an agent request an app from a template over MCP', slug: 'guides/agent-request-from-a-template' },
								{ label: 'Have an agent change a pull request', slug: 'guides/agent-change-a-pull-request' },
								{ label: 'Have an agent fix drift', slug: 'guides/agent-fix-drift' },
								{ label: 'Start an agent from an alert', slug: 'guides/agent-start-from-an-alert' },
								{ label: 'Have a model review a pull request', slug: 'guides/agent-review-a-pull-request' },
							],
						},
					],
				},
				{
					label: 'Reference',
					collapsed: true,
					items: [
						{ label: 'terragucci.yml keys', slug: 'reference/config' },
						{ label: 'CLI commands', slug: 'reference/cli' },
						{ label: 'The CLI\'s JSON output', slug: 'reference/cli-json' },
						{ label: 'Stages', slug: 'reference/stages' },
						{ label: 'The generated pipeline', slug: 'reference/pipeline' },
						{ label: 'The plan report', slug: 'reference/report' },
						{ label: 'Report JSON schema', slug: 'reference/report-schema' },
						{ label: 'The reports bucket', slug: 'reference/reports-bucket' },
						{ label: 'Webhook event schema', slug: 'reference/notify-event' },
						{ label: 'The audit trail', slug: 'reference/audit-trail' },
						{ label: 'Migration files', slug: 'reference/migration-files' },
						{ label: 'Versions and pins', slug: 'reference/versions-and-pins' },
						{ label: 'Repository dependencies', slug: 'reference/what-your-repository-depends-on' },
						{ label: 'State backends', slug: 'reference/state-backends' },
						{ label: 'Delivery metrics', slug: 'reference/delivery-metrics' },
						{ label: 'Environment variables and credentials', slug: 'reference/environment' },
						{ label: 'Tips', slug: 'reference/tips' },
						{ label: 'Policy', slug: 'reference/policy' },
						{ label: 'Threat model', slug: 'reference/threat-model' },
						{ label: 'Responses to pipeline events', slug: 'reference/responses' },
						{ label: 'Traces and metrics', slug: 'reference/observability' },
						{ label: 'Forge CI and Prow', slug: 'reference/runtimes' },
						{ label: 'Scale', slug: 'reference/scale' },
					],
				},
				{
					label: 'Concepts',
					collapsed: true,
					items: [
						{ label: 'Waves and approvals', slug: 'concepts/waves-and-approvals' },
						{ label: 'Plan grouping', slug: 'concepts/why-plans-are-grouped' },
						{ label: 'Approvals as records in your repo', slug: 'concepts/approvals-as-records' },
						{ label: 'Locking and staleness', slug: 'concepts/locking-and-staleness' },
						{ label: 'Job triggers', slug: 'concepts/job-triggers' },
						{ label: 'Control repo', slug: 'concepts/control-repo' },
						{ label: 'Setting levels', slug: 'concepts/setting-levels' },
						{ label: 'Splitting a root', slug: 'concepts/splitting-a-root' },
						{ label: 'Glossary', slug: 'concepts/glossary' },
					],
				},
				{
					label: 'Standards',
					collapsed: true,
					items: [
						{ label: 'Overview', slug: 'standards' },
						{ label: 'Feature checklist', slug: 'standards/tacos-guru' },
						{ label: 'Access and identity', slug: 'standards/access-and-identity' },
						{ label: 'Supply chain', slug: 'standards/supply-chain' },
					],
				},
				{ label: 'Changes in 0.4.38', slug: 'reference/whats-new' },
				{ label: 'The launch party', slug: 'launch-party' },
			],
		}),
	],
});
