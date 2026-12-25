import { readFile } from 'node:fs/promises';

const ORG = 'sociedadeDosDevs';

interface User { login: string }
interface Repository { name: string; html_url: string; private: boolean; owner: User }
interface Issue {
  number: number;
  title: string;
  html_url: string;
  state: 'open' | 'closed';
  state_reason: string | null;
  author_association: string;
  assignees: User[];
}
interface PullRequest {
  body: string | null;
  draft: boolean;
  state: 'open' | 'closed';
  merged: boolean;
  author_association: string;
}
interface GitHubEvent { repository: Repository; issue?: Issue; pull_request?: PullRequest }

interface NotionPage {
  id: string;
  properties: { Status?: { status: { name: string } | null } };
}
interface NotionQueryResult { results: NotionPage[] }

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Variável de ambiente ausente: ${name}`);
  return value;
}

const token = env('NOTION_TOKEN');
const tasksId = env('NOTION_TASKS_ID');
const projectsId = env('NOTION_PROJECTS_ID');

function parseUserMap(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null) return {};
  return Object.fromEntries(
    Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === 'string'),
  );
}
const userMap = parseUserMap(process.env.NOTION_USERS);

async function notion<T>(method: 'POST' | 'PATCH', path: string, body: object): Promise<T> {
  const response = await fetch(`https://api.notion.com/v1${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Notion-Version': '2025-09-03',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`Notion ${method} ${path}: ${response.status} ${await response.text()}`);
  }
  return (await response.json()) as T;
}

async function findByUrl(dataSourceId: string, property: string, url: string): Promise<NotionPage | undefined> {
  const { results } = await notion<NotionQueryResult>('POST', `/data_sources/${dataSourceId}/query`, {
    filter: { property, url: { equals: url } },
    page_size: 1,
  });
  return results[0];
}

const title = (content: string) => ({ title: [{ text: { content: content.slice(0, 2000) } }] });
const text = (content: string) => ({ rich_text: [{ text: { content } }] });
const status = (name: string) => ({ status: { name } });

function create(dataSourceId: string, properties: object): Promise<NotionPage> {
  return notion<NotionPage>('POST', '/pages', {
    parent: { type: 'data_source_id', data_source_id: dataSourceId },
    properties,
  });
}

async function findOrCreateProject(repo: Repository): Promise<string> {
  const existing = await findByUrl(projectsId, 'Repositório', repo.html_url);
  if (existing) return existing.id;
  const created = await create(projectsId, {
    Projeto: title(repo.name),
    'Repositório': { url: repo.html_url },
    Status: status('Em andamento'),
  });
  return created.id;
}

/** Retorna o novo status, ou undefined para manter o que foi definido no Notion. */
function nextStatus(issue: Issue, current: string | undefined): string | undefined {
  if (issue.state === 'closed') {
    return issue.state_reason === 'completed' ? 'Concluída' : 'Backlog';
  }
  const reset = current === undefined || current === 'Concluída';
  if (issue.assignees.length > 0) {
    return reset || current === 'Backlog' || current === 'A fazer' ? 'Em andamento' : undefined;
  }
  return reset ? 'A fazer' : undefined;
}

async function syncIssue(repo: Repository, issue: Issue): Promise<void> {
  const page = await findByUrl(tasksId, 'GitHub URL', issue.html_url);
  const people = issue.assignees
    .map((user) => userMap[user.login])
    .filter((id): id is string => Boolean(id))
    .map((id) => ({ id }));
  const newStatus = nextStatus(issue, page?.properties.Status?.status?.name);
  const discarded = issue.state === 'closed' && issue.state_reason !== 'completed';

  const properties = {
    Tarefa: title(issue.title),
    ...(newStatus && { Status: status(newStatus) }),
    ...(people.length > 0 && { 'Responsável': { people } }),
    ...(discarded && { 'Observações': text('Fechada no GitHub sem conclusão.') }),
  };

  if (page) {
    await notion('PATCH', `/pages/${page.id}`, { properties });
    return;
  }
  await create(tasksId, {
    ...properties,
    'GitHub URL': { url: issue.html_url },
    Projeto: { relation: [{ id: await findOrCreateProject(repo) }] },
  });
}

/** PRs só mudam o status das issues citadas com "closes #n", "fixes #n" ou "resolves #n". */
async function syncPullRequest(repo: Repository, pr: PullRequest): Promise<void> {
  const inReview = pr.state === 'open' && !pr.draft;
  const abandoned = pr.state === 'closed' && !pr.merged;
  if (!inReview && !abandoned) return; // merge fecha a issue, que dispara o próprio evento

  const matches = (pr.body ?? '').matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)\b/gi);
  const numbers = new Set([...matches].map((m) => m[1]));

  for (const number of numbers) {
    const page = await findByUrl(tasksId, 'GitHub URL', `${repo.html_url}/issues/${number}`);
    if (!page) continue;
    const current = page.properties.Status?.status?.name;
    if (current === 'Concluída' || (abandoned && current !== 'Em revisão')) continue;
    await notion('PATCH', `/pages/${page.id}`, {
      properties: { Status: status(inReview ? 'Em revisão' : 'Em andamento') },
    });
  }
}

async function main(): Promise<void> {
  const event = JSON.parse(await readFile(env('GITHUB_EVENT_PATH'), 'utf8')) as GitHubEvent;
  const { repository, issue, pull_request: pr } = event;

  if (repository.owner.login.toLowerCase() !== ORG.toLowerCase()) {
    throw new Error(`Repositório fora da organização ${ORG}.`);
  }

  // Em repositório público, ignora itens abertos por pessoas de fora.
  const association = (issue ?? pr)?.author_association ?? '';
  if (!repository.private && !['OWNER', 'MEMBER', 'COLLABORATOR'].includes(association)) {
    console.log('Autor externo: nada a sincronizar.');
    return;
  }

  if (issue) await syncIssue(repository, issue);
  else if (pr) await syncPullRequest(repository, pr);
}

await main();
