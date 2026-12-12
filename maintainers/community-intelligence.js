'use strict';

// Node.js 18+; no external dependencies.
// Usage: node community-intelligence.js [days]
const fs = require('node:fs');
const path = require('node:path');
const OWNER = 'Harbormaster-AI';
const REPO = 'community';
const GROUPS = ['adoption', 'demand', 'ecosystem', 'ai', 'blueprint', 'platform'];
const maintainers = new Set((process.env.COMMUNITY_MAINTAINERS || 'complexmathguy').split(',').map(x => x.trim().toLowerCase()).filter(Boolean));
const role = login => !login ? 'unknown' : /\[bot\]$/i.test(login) ? 'bot' : maintainers.has(login.toLowerCase()) ? 'maintainer' : 'external';
const seed = i => i.labels.includes('community: seed-content');
const token = process.env.GITHUB_TOKEN;
const days = Number(process.argv[2] ?? 7);
const end = new Date();
const start = new Date(end.getTime() - days * 86400000);
const inPeriod = date => date && Date.parse(date) >= start.getTime() && Date.parse(date) <= end.getTime();
const clean = value => String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function graphql(query, variables) {
  const response = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'Harbormaster-Community-Intelligence' },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(60000)
  });
  if (!response.ok) throw new Error(`GitHub API HTTP ${response.status}`);
  const result = await response.json();
  if (result.errors?.length) throw new Error(result.errors.map(e => e.message).join('; '));
  if (!result.data) throw new Error('GitHub returned no data');
  return result.data;
}

async function collect(kind) {
  const extra = kind === 'issues' ? 'state closedAt' : 'isAnswered answerChosenAt category { name isAnswerable }';
  const query = `query($owner:String!, $repo:String!, $cursor:String) {
    repository(owner:$owner,name:$repo) {
      ${kind}(first:50,after:$cursor,orderBy:{field:UPDATED_AT,direction:DESC}) {
        pageInfo { hasNextPage endCursor }
        nodes { id number title url createdAt updatedAt author { login }
          labels(first:100) { nodes { name } pageInfo { hasNextPage endCursor } }
          comments { totalCount } ${extra}
        }
      }
    }
  }`;
  const items = [];
  let cursor = null;
  do {
    const data = await graphql(query, { owner: OWNER, repo: REPO, cursor });
    const page = data.repository?.[kind];
    if (!page) throw new Error(`Cannot read ${kind} from ${OWNER}/${REPO}`);
    for (const item of page.nodes.filter(Boolean)) {
      
      // Fetch additional labels if an item exceeds the initial label page.
      let labels = item.labels.nodes.map(l => l.name);
      let info = item.labels.pageInfo;
      while (info.hasNextPage) {
        const type = kind === 'issues' ? 'Issue' : 'Discussion';
        const more = await graphql(`query($id:ID!,$cursor:String){node(id:$id){... on ${type}{labels(first:100,after:$cursor){nodes{name} pageInfo{hasNextPage endCursor}}}}}`, { id: item.id, cursor: info.endCursor });
        labels.push(...more.node.labels.nodes.map(l => l.name));
        info = more.node.labels.pageInfo;
      }
      items.push({ ...item, labels, kind, messages: await collectMessages(item.id, kind) });
    }
    if (!page.pageInfo.hasNextPage) break;
    cursor = page.pageInfo.endCursor;
  } while (cursor);
  return items;
}

async function collectMessages(id, kind) {
  const type = kind === 'issues' ? 'Issue' : 'Discussion';
  const fields = 'id createdAt author { login }';
  const messages = [];
  let cursor = null;
  do {
    const data = await graphql(`query($id:ID!,$cursor:String){node(id:$id){... on ${type}{comments(first:50,after:$cursor){nodes{${fields}} pageInfo{hasNextPage endCursor}}}}}`, {id,cursor});
    const page = data.node.comments;
    for (const comment of page.nodes.filter(Boolean)) {
      messages.push(comment);
      if (kind === 'discussions') {
        let replyCursor = null;
        do {
          const replies = await graphql(`query($id:ID!,$cursor:String){node(id:$id){... on DiscussionComment{replies(first:50,after:$cursor){nodes{${fields}} pageInfo{hasNextPage endCursor}}}}}`, {id:comment.id,cursor:replyCursor});
          const r = replies.node.replies;
          messages.push(...r.nodes.filter(Boolean));
          replyCursor = r.pageInfo.hasNextPage ? r.pageInfo.endCursor : null;
        } while(replyCursor);
      }
    }
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while(cursor);
  return messages;
}

function medianHours(values) {
  if (!values.length) return 'N/A';
  values.sort((a,b)=>a-b);
  return ((values[Math.floor((values.length-1)/2)] + values[Math.floor(values.length/2)])/7200000).toFixed(1);
}

function report(allIssues, allDiscussions) {
  const history = [...allIssues, ...allDiscussions];
  const issues = allIssues.filter(i=>inPeriod(i.updatedAt));
  const discussions = allDiscussions.filter(i=>inPeriod(i.updatedAt));
  const all = [...issues, ...discussions];
  const events = history.flatMap(i=>[i,...i.messages]);
  const participants = (from,to,who) => new Set(events.filter(e=>role(e.author?.login)===who && Date.parse(e.createdAt)>=from && Date.parse(e.createdAt)<to).map(e=>e.author.login.toLowerCase()));
  const current = participants(+start,+end,'external');
  const previous = participants(+start-days*86400000,+start,'external');
  const earlier = participants(0,+start,'external');
  const team = participants(+start,+end,'maintainer');
  const externalItems = history.filter(i=>role(i.author?.login)==='external' && !seed(i));
  const support = externalItems.filter(i=>i.kind==='issues' || i.category?.isAnswerable);
  const backlog = support.filter(i=>i.kind==='issues'?i.state==='OPEN':!i.isAnswered);
  const responses = support.filter(i=>inPeriod(i.createdAt)).flatMap(i=>{
    const first = i.messages.filter(m=>role(m.author?.login)==='maintainer' && Date.parse(m.createdAt)>=Date.parse(i.createdAt)).sort((a,b)=>Date.parse(a.createdAt)-Date.parse(b.createdAt))[0];
    return first ? [Date.parse(first.createdAt)-Date.parse(i.createdAt)] : [];
  });
  const resolutions = support.flatMap(i=>{const d=i.kind==='issues' ? (i.state==='CLOSED'?i.closedAt:null) : (i.isAnswered?i.answerChosenAt:null); return inPeriod(d)?[Date.parse(d)-Date.parse(i.createdAt)]:[];});
  const seedComments = history.filter(seed).flatMap(i=>i.messages).filter(m=>inPeriod(m.createdAt)&&role(m.author?.login)==='external');
  const authors = new Set(all.map(i => i.author?.login).filter(Boolean));
  const unanswered = discussions.filter(d => d.category?.isAnswerable && !d.isAnswered && !seed(d) && role(d.author?.login)==='external');
  const lines = [ '# Harbormaster Community Intelligence', '',
    `Period: ${start.toISOString()} to ${end.toISOString()} (UTC)`, '',
    `Repository: https://github.com/${OWNER}/${REPO}`, '',
    '## Activity summary', '', '| Metric | Count |', '|---|---:|',
    `| Issues created | ${issues.filter(i => inPeriod(i.createdAt)).length} |`,
    `| Issues updated (including new) | ${issues.length} |`,
    `| Active-period issues currently open | ${issues.filter(i => i.state === 'OPEN').length} |`,
    `| Issues currently closed with closure in period | ${issues.filter(i => inPeriod(i.closedAt)).length} |`,
    `| Discussions created | ${discussions.filter(i => inPeriod(i.createdAt)).length} |`,
    `| Discussions updated (including new) | ${discussions.length} |`,
    `| Active-period Q&A discussions unanswered | ${unanswered.length} |`,
    `| Discussions with current answer chosen in period | ${discussions.filter(i => inPeriod(i.answerChosenAt)).length} |`,
    `| Distinct authors of active items | ${authors.size} |`,
    `| Active items without classification labels | ${all.filter(i => !i.labels.some(l => GROUPS.some(g => l.startsWith(g + ':')))).length} |`, '' ];
  lines.push('## Participation and support', '', '| Metric | Value |','|---|---:|',
    `| External participants | ${current.size} |`,
    `| External participants in preceding equal period | ${previous.size} |`,
    `| New observed external participants | ${[...current].filter(x=>!earlier.has(x)).length} |`,
    `| Returning external participants | ${[...current].filter(x=>earlier.has(x)).length} |`,
    `| Active maintainers | ${team.size} |`,
    `| External items created | ${externalItems.filter(i=>inPeriod(i.createdAt)).length} |`,
    `| Maintainer items created | ${history.filter(i=>inPeriod(i.createdAt)&&role(i.author?.login)==='maintainer').length} |`,
    `| External comments/replies on seed content | ${seedComments.length} |`,
    `| Unique external seed-content commenters | ${new Set(seedComments.map(m=>m.author.login.toLowerCase())).size} |`,
    `| Outstanding external support items (all ages) | ${backlog.length} |`,
    `| Median first maintainer response (hours; ${responses.length} samples) | ${medianHours(responses)} |`,
    `| Median time to current resolution (hours; ${resolutions.length} samples) | ${medianHours(resolutions)} |`, '');
  const headings = { adoption:'Adoption barriers', demand:'Engineering demand', ecosystem:'Ecosystem opportunities', ai:'AI environments', blueprint:'Blueprint activity', platform:'Platform activity' };
  for (const group of GROUPS) {
    const counts = new Map();
    for (const item of all.filter(i=>!seed(i)&&role(i.author?.login)==='external')) for (const label of new Set(item.labels)) {
      if (!label.startsWith(group + ':')) continue;
      const count = counts.get(label) ?? { issues:0, discussions:0 };
      count[item.kind]++;
      counts.set(label, count);
    }
    lines.push(`## ${headings[group]}`, '');
    if (!counts.size) lines.push('No classified activity in this period.', '');
    else {
      lines.push('| Label | Issues | Discussions |', '|---|---:|---:|');
      for (const [label, count] of [...counts].sort((a,b) => (b[1].issues+b[1].discussions)-(a[1].issues+a[1].discussions) || a[0].localeCompare(b[0]))) lines.push(`| ${clean(label)} | ${count.issues} | ${count.discussions} |`);
      lines.push('');
    }
  }
  function details(title, items) {
    lines.push(`## ${title}`, '');
    if (!items.length) { lines.push('None.', ''); return; }
    lines.push('| Item | Title | Status / category | Total comments | Labels |', '|---|---|---|---:|---|');
    for (const i of items) lines.push(`| [#${i.number}](${i.url}) | ${clean(i.title)} | ${clean(i.state ?? i.category?.name)} | ${i.comments.totalCount} | ${clean(i.labels.join(', ') || 'Unlabeled')} |`);
    lines.push('');
  }
  details('Outstanding external support backlog (all ages)', backlog);
  details('Unanswered active Q&A', unanswered);
  details('Active issues', issues);
  details('Active discussions', discussions);
  lines.push('## Interpretation notes', '', 'Activity tables use last update timestamps; participation uses creation timestamps of items, comments and discussion replies. New means first observed in currently accessible repository history; deleted content and unknown authors are not counted. Maintainers are configured by COMMUNITY_MAINTAINERS (comma-separated); bot logins ending in [bot] are excluded from participation. Classification counts cover external-authored non-seed items only. Support includes external issues and answerable discussions, excluding seed content. Response median covers new support items with a maintainer response; resolution uses current closure/answer timestamps in the period, not historical reopen events. Labels and statuses are current snapshots. Comment totals in detail tables are lifetime API counts. Full-history collection may become expensive as the community grows.', '');
  return lines.join('\n');
}

async function main() {
  if (!token) throw new Error('Set GITHUB_TOKEN before running this utility.');
  if (!Number.isInteger(days) || days < 1 || days > 3650) throw new Error('Reporting days must be an integer from 1 to 3650.');
  console.log(`Collecting ${days} days of community activity...`);
  const issues = await collect('issues');
  const discussions = await collect('discussions');
  const dir = path.join(__dirname, 'reports');
  fs.mkdirSync(dir, { recursive:true });
  const filename = path.join(dir, `community-intelligence-${end.toISOString().slice(0,10)}-${days}d.md`);
  fs.writeFileSync(filename, report(issues, discussions), 'utf8');
  console.log(`Collected ${issues.length} issues and ${discussions.length} discussions.`);
  console.log(`Report: ${filename}`);
}

main().catch(error => { console.error(`Community intelligence failed: ${error.message}`); process.exitCode = 1; });
