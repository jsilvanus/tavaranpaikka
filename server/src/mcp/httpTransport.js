import express from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpServer } from './server.js';

function methodNotAllowed() {
  return {
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Method not allowed.' },
    id: null,
  };
}

/**
 * Create Express router mounting the MCP Streamable HTTP endpoint.
 * Every request must pass `authenticate` (Tunnus sign-in) before it reaches the MCP server.
 *
 * @param {{
 *   db: import('../db.js').DbClient,
 *   storage: import('../storage.js').ObjectStorage,
 *   config: import('../config.js').AppConfig,
 *   authenticate: import('express').RequestHandler
 * }} deps
 * @returns {import('express').Router}
 */
export function createMcpRouter({ db, storage, config, authenticate }) {
  const router = express.Router();

  router.use('/mcp', authenticate);

  router.head('/mcp', (_req, res) => {
    res.status(200).end();
  });

  router.get('/mcp', (_req, res) => {
    res.status(405).json(methodNotAllowed());
  });

  router.delete('/mcp', (_req, res) => {
    res.status(405).json(methodNotAllowed());
  });

  router.post('/mcp', async (req, res, next) => {
    try {
      // @ts-ignore - set by the authenticate middleware
      const anonymous = req.mcpAnonymous === true;
      // @ts-ignore - set by the authenticate middleware
      const principal = anonymous ? null : req.mcpPrincipal;
      if (!anonymous && !principal) {
        return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
      }
      const mcpServer = createMcpServer({
        db,
        storage,
        config,
        principal,
        defaultLocale: config.defaultLocale,
      });

      // Stateless: no session id is issued, so nothing anonymous can be reused later.
      const transport = new StreamableHTTPServerTransport({});
      // @ts-ignore
      await mcpServer.connect(transport);

      res.on('close', () => {
        transport.close().catch(() => {});
        mcpServer.close().catch(() => {});
      });

      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
