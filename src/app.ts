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
// (`*/*`, `application/*`) without `text/event-stream` by normalizing Accept before the MCP SDK's
// strict Streamable HTTP header check.
function normalizeMcpAccept(request: Request): Request {
  const accept = request.headers.get('accept');
  if (accept !== null && accept.trim() !== '') {
    const lower = accept.toLowerCase();
    if (accept.includes('application/json') && accept.includes('text/event-stream')) return request;
    if (!lower.includes('application/json') && !lower.includes('application/*') && !lower.includes('*/*')) {
      return request;
    }
  }
  const headers = new Headers(request.headers);
  headers.set('accept', 'application/json, text/event-stream');
  return new Request(request, { headers });
}

export function createApp(deps: ServerDeps = {}): Hono<Bindings> {
  const app = new Hono<Bindings>();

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
      skills: [{ name: SKILL_NAME, uri: SKILL_URI, url: `${origin}/skill.md` }]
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
        ''
      ].join('\n')
    );
  app.get('/', (c) => landing(new URL(c.req.url).origin));
  app.get('/index.txt', (c) => landing(new URL(c.req.url).origin));

  app.post('/mcp', async (c) => {
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize: MAX_REQUEST_BODY_BYTES
    });
    const server = createServer(c.env, { upstreamBudget: MAX_UPSTREAM_REQUESTS_PER_HTTP_REQUEST, ...deps });
    await server.connect(transport);
    return withCors(await transport.handleRequest(normalizeMcpAccept(c.req.raw)));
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
