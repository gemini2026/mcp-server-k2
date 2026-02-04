#!/usr/bin/env node

/**
 * K2 MCP Server for Claude Code
 *
 * Provides semantic code search and persistent memory capabilities
 * through the Model Context Protocol.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";

// K2 API configuration
const K2_API_HOST = process.env.K2_API_HOST || "https://api.knowledge2.ai";
const K2_API_KEY = process.env.K2_API_KEY;
const K2_CORPUS_ID = process.env.K2_CORPUS_ID;
const K2_PROJECT_ID = process.env.K2_PROJECT_ID;

interface SearchResult {
  chunk_id: string;
  text: string;
  score: number;
  metadata?: {
    source_uri?: string;
    file_path?: string;
    [key: string]: unknown;
  };
}

interface SearchResponse {
  results: SearchResult[];
  query: string;
}

interface CorpusInfo {
  id: string;
  name: string;
  document_count: number;
  chunk_count: number;
  index_status: {
    dense: string;
    sparse: string;
  };
}

// K2 API client
class K2Client {
  private apiHost: string;
  private apiKey: string;

  constructor(apiHost: string, apiKey: string) {
    this.apiHost = apiHost;
    this.apiKey = apiKey;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown
  ): Promise<T> {
    const response = await fetch(`${this.apiHost}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": this.apiKey,
      },
      body: body ? JSON.stringify(body) : undefined,
    });

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`K2 API error: ${response.status} - ${error}`);
    }

    return response.json() as Promise<T>;
  }

  async search(
    corpusId: string,
    query: string,
    options: {
      topK?: number;
      hybrid?: boolean;
      includeText?: boolean;
    } = {}
  ): Promise<SearchResponse> {
    const { topK = 10, hybrid = true, includeText = true } = options;

    return this.request<SearchResponse>(
      "POST",
      `/v1/corpora/${corpusId}/search`,
      {
        query,
        top_k: topK,
        hybrid: hybrid
          ? {
              enabled: true,
              fusion_mode: "rrf",
              rrf_k: 60,
              dense_weight: 0.6,
              sparse_weight: 0.4,
            }
          : { enabled: false },
        return: {
          include_text: includeText,
          include_scores: true,
          include_provenance: true,
        },
      }
    );
  }

  async uploadDocument(
    corpusId: string,
    content: string,
    sourceUri: string,
    metadata?: Record<string, unknown>
  ): Promise<{ document_id: string; job_id?: string }> {
    return this.request("POST", `/v1/corpora/${corpusId}/documents`, {
      raw_text: content,
      source_uri: sourceUri,
      metadata,
      auto_index: true,
    });
  }

  async uploadDocumentsBatch(
    corpusId: string,
    documents: Array<{
      raw_text: string;
      source_uri: string;
      metadata?: Record<string, unknown>;
    }>
  ): Promise<{ job_id: string; count: number }> {
    return this.request("POST", `/v1/corpora/${corpusId}/documents:batch`, {
      documents,
      auto_index: true,
    });
  }

  async getCorpus(corpusId: string): Promise<CorpusInfo> {
    return this.request<CorpusInfo>("GET", `/v1/corpora/${corpusId}`);
  }

  async listCorpora(projectId: string): Promise<{ corpora: CorpusInfo[] }> {
    return this.request<{ corpora: CorpusInfo[] }>(
      "GET",
      `/v1/projects/${projectId}/corpora`
    );
  }

  async createCorpus(
    projectId: string,
    name: string
  ): Promise<{ id: string; name: string }> {
    return this.request("POST", `/v1/projects/${projectId}/corpora`, { name });
  }

  async buildIndexes(
    corpusId: string,
    options: { dense?: boolean; sparse?: boolean } = {}
  ): Promise<{ job_id: string }> {
    const { dense = true, sparse = true } = options;
    return this.request("POST", `/v1/corpora/${corpusId}/indexes:build`, {
      dense,
      sparse,
    });
  }

  async getJob(jobId: string): Promise<{ status: string; error?: string }> {
    return this.request("GET", `/v1/jobs/${jobId}`);
  }
}

// Tool definitions
const TOOLS: Tool[] = [
  {
    name: "k2_search",
    description: `Semantic search across your indexed codebase. Uses hybrid retrieval (dense vectors + BM25 keywords) for best results.

Use this to find:
- Code related to a concept (e.g., "authentication middleware")
- Similar implementations (e.g., "error handling patterns")
- Specific functionality (e.g., "database connection pooling")

Returns relevant code chunks with file paths and scores.`,
    inputSchema: {
      type: "object" as const,
      properties: {
        query: {
          type: "string",
          description: "Natural language search query",
        },
        top_k: {
          type: "number",
          description: "Number of results to return (default: 10)",
          default: 10,
        },
        corpus_id: {
          type: "string",
          description:
            "Corpus ID to search (uses K2_CORPUS_ID env var if not provided)",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "k2_index_file",
    description: `Index a single file into K2 for semantic search.

The file content will be chunked and embedded for retrieval.
Use this when you want to add a specific file to the searchable index.`,
    inputSchema: {
      type: "object" as const,
      properties: {
        file_path: {
          type: "string",
          description: "Path to the file to index",
        },
        content: {
          type: "string",
          description: "File content to index",
        },
        corpus_id: {
          type: "string",
          description:
            "Corpus ID to index into (uses K2_CORPUS_ID env var if not provided)",
        },
      },
      required: ["file_path", "content"],
    },
  },
  {
    name: "k2_index_files_batch",
    description: `Index multiple files at once into K2.

More efficient than indexing files one by one.
Use this when setting up initial codebase indexing.`,
    inputSchema: {
      type: "object" as const,
      properties: {
        files: {
          type: "array",
          items: {
            type: "object",
            properties: {
              file_path: { type: "string" },
              content: { type: "string" },
            },
            required: ["file_path", "content"],
          },
          description: "Array of files with path and content",
        },
        corpus_id: {
          type: "string",
          description:
            "Corpus ID to index into (uses K2_CORPUS_ID env var if not provided)",
        },
      },
      required: ["files"],
    },
  },
  {
    name: "k2_status",
    description: `Get status of your K2 corpus including document count, index status, and configuration.`,
    inputSchema: {
      type: "object" as const,
      properties: {
        corpus_id: {
          type: "string",
          description:
            "Corpus ID to check (uses K2_CORPUS_ID env var if not provided)",
        },
      },
    },
  },
  {
    name: "k2_list_corpora",
    description: `List all available corpora in your K2 project.`,
    inputSchema: {
      type: "object" as const,
      properties: {
        project_id: {
          type: "string",
          description:
            "Project ID (uses K2_PROJECT_ID env var if not provided)",
        },
      },
    },
  },
  {
    name: "k2_create_corpus",
    description: `Create a new corpus for indexing code. A corpus is a collection of documents that can be searched together.`,
    inputSchema: {
      type: "object" as const,
      properties: {
        name: {
          type: "string",
          description:
            "Name for the new corpus (e.g., 'my-project-code', 'frontend-components')",
        },
        project_id: {
          type: "string",
          description:
            "Project ID (uses K2_PROJECT_ID env var if not provided)",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "k2_build_indexes",
    description: `Build or rebuild the search indexes for a corpus. Run this after adding new documents.`,
    inputSchema: {
      type: "object" as const,
      properties: {
        corpus_id: {
          type: "string",
          description:
            "Corpus ID to build indexes for (uses K2_CORPUS_ID env var if not provided)",
        },
        dense: {
          type: "boolean",
          description: "Build dense (semantic) index (default: true)",
          default: true,
        },
        sparse: {
          type: "boolean",
          description: "Build sparse (keyword) index (default: true)",
          default: true,
        },
      },
    },
  },
];

// Create MCP server
const server = new Server(
  {
    name: "k2-mcp-server",
    version: "0.1.0",
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

// Initialize K2 client
function getK2Client(): K2Client {
  if (!K2_API_KEY) {
    throw new Error("K2_API_KEY environment variable is required");
  }
  return new K2Client(K2_API_HOST, K2_API_KEY);
}

function getCorpusId(providedId?: string): string {
  const corpusId = providedId || K2_CORPUS_ID;
  if (!corpusId) {
    throw new Error(
      "Corpus ID is required. Provide corpus_id parameter or set K2_CORPUS_ID environment variable."
    );
  }
  return corpusId;
}

function getProjectId(providedId?: string): string {
  const projectId = providedId || K2_PROJECT_ID;
  if (!projectId) {
    throw new Error(
      "Project ID is required. Provide project_id parameter or set K2_PROJECT_ID environment variable."
    );
  }
  return projectId;
}

// Handle tool listing
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return { tools: TOOLS };
});

// Handle tool calls
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  const client = getK2Client();

  try {
    switch (name) {
      case "k2_search": {
        const corpusId = getCorpusId(args?.corpus_id as string | undefined);
        const query = args?.query as string;
        const topK = (args?.top_k as number) || 10;

        const response = await client.search(corpusId, query, { topK });

        const formattedResults = response.results
          .map((r, i) => {
            const filePath = r.metadata?.file_path || r.metadata?.source_uri || "unknown";
            return `[${i + 1}] ${filePath} (score: ${r.score.toFixed(3)})\n${r.text}`;
          })
          .join("\n\n---\n\n");

        return {
          content: [
            {
              type: "text" as const,
              text: `Found ${response.results.length} results for "${query}":\n\n${formattedResults}`,
            },
          ],
        };
      }

      case "k2_index_file": {
        const corpusId = getCorpusId(args?.corpus_id as string | undefined);
        const filePath = args?.file_path as string;
        const content = args?.content as string;

        const response = await client.uploadDocument(corpusId, content, filePath, {
          file_path: filePath,
          indexed_at: new Date().toISOString(),
        });

        return {
          content: [
            {
              type: "text" as const,
              text: `Indexed file: ${filePath}\nDocument ID: ${response.document_id}${response.job_id ? `\nJob ID: ${response.job_id}` : ""}`,
            },
          ],
        };
      }

      case "k2_index_files_batch": {
        const corpusId = getCorpusId(args?.corpus_id as string | undefined);
        const files = args?.files as Array<{ file_path: string; content: string }>;

        const documents = files.map((f) => ({
          raw_text: f.content,
          source_uri: f.file_path,
          metadata: {
            file_path: f.file_path,
            indexed_at: new Date().toISOString(),
          },
        }));

        const response = await client.uploadDocumentsBatch(corpusId, documents);

        return {
          content: [
            {
              type: "text" as const,
              text: `Indexed ${response.count} files\nJob ID: ${response.job_id}`,
            },
          ],
        };
      }

      case "k2_status": {
        const corpusId = getCorpusId(args?.corpus_id as string | undefined);
        const corpus = await client.getCorpus(corpusId);

        return {
          content: [
            {
              type: "text" as const,
              text: `Corpus: ${corpus.name} (${corpus.id})
Documents: ${corpus.document_count}
Chunks: ${corpus.chunk_count}
Dense Index: ${corpus.index_status.dense}
Sparse Index: ${corpus.index_status.sparse}`,
            },
          ],
        };
      }

      case "k2_list_corpora": {
        const projectId = getProjectId(args?.project_id as string | undefined);
        const response = await client.listCorpora(projectId);

        const list = response.corpora
          .map((c) => `- ${c.name} (${c.id}): ${c.document_count} docs`)
          .join("\n");

        return {
          content: [
            {
              type: "text" as const,
              text: `Available corpora:\n${list || "No corpora found"}`,
            },
          ],
        };
      }

      case "k2_create_corpus": {
        const projectId = getProjectId(args?.project_id as string | undefined);
        const name = args?.name as string;

        const corpus = await client.createCorpus(projectId, name);

        return {
          content: [
            {
              type: "text" as const,
              text: `Created corpus: ${corpus.name}\nID: ${corpus.id}\n\nSet K2_CORPUS_ID=${corpus.id} to use this corpus by default.`,
            },
          ],
        };
      }

      case "k2_build_indexes": {
        const corpusId = getCorpusId(args?.corpus_id as string | undefined);
        const dense = args?.dense !== false;
        const sparse = args?.sparse !== false;

        const response = await client.buildIndexes(corpusId, { dense, sparse });

        return {
          content: [
            {
              type: "text" as const,
              text: `Building indexes for corpus ${corpusId}\nJob ID: ${response.job_id}\nDense: ${dense}, Sparse: ${sparse}`,
            },
          ],
        };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      content: [
        {
          type: "text" as const,
          text: `Error: ${message}`,
        },
      ],
      isError: true,
    };
  }
});

// Start server
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("K2 MCP Server running on stdio");
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
