/** HTTP surface: the stateless Streamable HTTP MCP endpoint plus health, discovery and landing routes. */
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Hono } from 'hono';
import { readConfig, type ConfigEnv } from './config';
import { MAX_REQUEST_BODY_BYTES, MAX_UPSTREAM_REQUESTS_PER_HTTP_REQUEST } from './contract/limits';
import { SKILL_EXTENSION, SKILL_MD, SKILL_NAME, SKILL_URI } from './contract/skill';
import { TOOL_NAMES } from './contract/tools';
import { corsHeaders, jsonResponse, markdownResponse, textResponse, withCors } from './http';
import { createServer, type ServerDeps } from './server';
import { VERSION } from './version';

type Bindings = { Bindings: ConfigEnv };

const DESCRIPTION = 'Read-only MCP server for public X/Twitter posts, profiles, timelines and trends via twitter.2-38.com.';

// This endpoint is stateless and always replies with application/json (never SSE on POST).
// Accept clients that omit Accept or send `Accept: application/json` / wildcard Accept
// (`*/*`, `application/*`) with q > 0 without `text/event-stream` by normalizing Accept before
// the MCP SDK's strict Streamable HTTP header check.
function acceptsJson(accept: string): boolean {
  let bestSpecificity = 0;
  let bestQ = 0;
  for (const rawRange of accept.split(',')) {
    const parts = rawRange.split(';').map((part) => part.trim().toLowerCase());
    const mediaType = parts[0];
    if (!mediaType) continue;
    const specificity =
      mediaType === 'application/json' ? 3 : mediaType === 'application/*' ? 2 : mediaType === '*/*' ? 1 : 0;
    if (specificity === 0) continue;

    let q = 1;
    let validQ = true;
    for (const param of parts.slice(1)) {
      if (!param.startsWith('q=')) continue;
      const parsed = Number(param.slice(2));
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
        validQ = false;
        break;
      }
      q = parsed;
    }
    if (!validQ) continue;

    if (specificity > bestSpecificity || (specificity === bestSpecificity && q > bestQ)) {
      bestSpecificity = specificity;
      bestQ = q;
    }
  }
  return bestSpecificity > 0 && bestQ > 0;
}

function normalizeMcpAccept(request: Request): Request | null {
  const accept = request.headers.get('accept');
  if (accept !== null && accept.trim() !== '') {
    if (!acceptsJson(accept)) return null;
    if (accept.includes('application/json') && accept.includes('text/event-stream')) return request;
  }
  const headers = new Headers(request.headers);
  headers.set('accept', 'application/json, text/event-stream');
  return new Request(request, { headers });
}

export function createApp(deps: ServerDeps = {}): Hono<Bindings> {
  // Non-strict routing: `/mcp/` and `/health/` are served like `/mcp` and `/health`, so a connector URL
  // pasted with a trailing slash does not end in a 404.
  const app = new Hono<Bindings>({ strict: false });

  app.options('*', () => new Response(null, { status: 204, headers: corsHeaders }));

  app.get('/health', (c) =>
    jsonResponse({ ok: true, service: 'x-mcp', version: VERSION, upstreamBaseUrl: readConfig(c.env).upstreamBaseUrl })
  );

  app.get('/skill.md', () => markdownResponse(SKILL_MD));
  app.get('/SKILL.md', () => markdownResponse(SKILL_MD));

  app.get('/.well-known/mcp.json', (c) => {
    const origin = new URL(c.req.url).origin;
    const endpoint = `${origin}/mcp`;
    return jsonResponse({
      name: 'x-mcp',
      version: VERSION,
      description: DESCRIPTION,
      transport: 'streamable-http',
      endpoint,
      mcpServers: { x: { url: endpoint } },
      tools: TOOL_NAMES,
      extensions: [SKILL_EXTENSION],
      skills: [{ name: SKILL_NAME, uri: SKILL_URI, url: `${origin}/skill.md` }],
      feedback: {
        url: 'https://kan.2-38.com/en/feedback',
        skillUrl: 'https://kan.2-38.com/SKILL.md',
        mcpEndpoint: 'https://kan.2-38.com/mcp',
        project: 'kandotrun/x-mcp'
      }
    });
  });

  const landing = (origin: string) =>
    textResponse(
      [
        'x-mcp',
        '',
        'Read-only MCP endpoint for public X (Twitter) data via twitter.2-38.com.',
        '',
        'MCP endpoint (Streamable HTTP):',
        `${origin}/mcp`,
        '',
        'Add it to Claude Code:',
        `claude mcp add --transport http --scope user x ${origin}/mcp`,
        '',
        'Try:',
        'get_post {"id":"https://x.com/jack/status/20"}',
        '',
        'Skill (SEP-2640 / HTTPS):',
        `${origin}/skill.md`,
        '',
        'Discovery:',
        `${origin}/.well-known/mcp.json`,
        '',
        'Docs: https://github.com/kandotrun/x-mcp',
        'Feedback: https://kan.2-38.com/en/feedback (MCP: https://kan.2-38.com/mcp)',
        ''
      ].join('\n')
    );
  app.get('/', (c) => landing(new URL(c.req.url).origin));
  app.get('/index.txt', (c) => landing(new URL(c.req.url).origin));

  app.post('/mcp', async (c) => {
    const request = normalizeMcpAccept(c.req.raw);
    if (!request) {
      return jsonResponse(
        { jsonrpc: '2.0', error: { code: -32000, message: 'Not Acceptable: client must accept application/json' }, id: null },
        406
      );
    }
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize: MAX_REQUEST_BODY_BYTES
    });
    const server = createServer(c.env, { upstreamBudget: MAX_UPSTREAM_REQUESTS_PER_HTTP_REQUEST, ...deps });
    await server.connect(transport);
    return withCors(await transport.handleRequest(request));
  });

  // Stateless server: no SSE stream to open (GET) and no session to end (DELETE).
  app.all('/mcp', () =>
    jsonResponse(
      {
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed: this MCP endpoint is stateless and accepts POST only.' },
        id: null
      },
      405,
      { Allow: 'POST, OPTIONS' }
    )
  );

  app.notFound((c) => jsonResponse({ error: 'not found', mcpEndpoint: `${new URL(c.req.url).origin}/mcp` }, 404));

  return app;
}

export default createApp();
