import { initDriver, neo4jDatabase } from '@/lib/db/neo4j';
import type { PageSnapshotEntry } from '@/lib/db/models/page';
import {
  isPageVectorisePending,
  isPageVectoriseSkipped,
} from '@/services/vectorise/page/pending';
import type { PageVectoriseSkipReason } from '@/services/vectorise/page/types';
import type { DateTime, Integer } from 'neo4j-driver';
import { fetchDocsSnapshot } from './client';

const DOCS_SOURCE = 'docs';

export interface DocsPageNeo4jState {
  slug: string;
  checksum: string | null;
  chunkCount: number;
  embeddingsUpdatedAt: DateTime | null;
  lastModified: DateTime | null;
  vectoriseStatus: string | null;
  vectoriseSkippedAt: DateTime | null;
  vectoriseSkipReason: PageVectoriseSkipReason | null;
}

export type PageVerifyLineStatus = 'ok' | 'warn' | 'fail';

export interface PageVerifyLine {
  slug: string;
  status: PageVerifyLineStatus;
  nodePresent: boolean;
  checksumCurrent: boolean;
  /** Checksum behind snapshot but embeddings already match stored page revision. */
  checksumMetadataOnly: boolean;
  chunkCount: number;
  vectorisePending: boolean;
  vectoriseSkipped: boolean;
  vectoriseSkipReason: PageVectoriseSkipReason | null;
}

export interface PageVerifySummary {
  totalPages: number;
  fullySynced: number;
  staleChecksum: number;
  missingFromNeo4j: number;
  noChunks: number;
  pendingVectorise: number;
  needsAttention: number;
}

export interface PageVerifyReport {
  lines: PageVerifyLine[];
  summary: PageVerifySummary;
}

/** Same skip condition as docs ingest when comparing stored vs snapshot checksum. */
export function isDocsChecksumCurrent(
  neo4jChecksum: string | null,
  snapshotChecksum: string
): boolean {
  return neo4jChecksum === snapshotChecksum;
}

/** Same predicate as pickPagesNeedingVectorisation in vectorise/page/neo4j.ts. */
export function isVectorisePending(
  embeddingsUpdatedAt: DateTime | null,
  lastModified: DateTime | null,
  vectoriseStatus: string | null = null,
  vectoriseSkippedAt: DateTime | null = null
): boolean {
  return isPageVectorisePending({
    embeddingsUpdatedAt,
    lastModified,
    vectoriseStatus,
    vectoriseSkippedAt,
  });
}

function toDateTime(value: unknown): DateTime | null {
  if (value == null) return null;
  if (typeof value === 'object' && value !== null && 'year' in value) {
    return value as DateTime;
  }
  return null;
}

export async function fetchDocsPagesNeo4jState(): Promise<Map<string, DocsPageNeo4jState>> {
  const driver = await initDriver();
  const session = driver.session({ database: neo4jDatabase() });

  try {
    const result = await session.run(
      `
      MATCH (p:Page { source: $source })
      OPTIONAL MATCH (p)-[:HAS_CHUNK]->(c:PageChunk)
      RETURN p.slug AS slug,
             p.checksum AS checksum,
             p.last_modified AS last_modified,
             p.embeddings_updated_at AS embeddings_updated_at,
             p.vectorise_status AS vectorise_status,
             p.vectorise_skipped_at AS vectorise_skipped_at,
             p.vectorise_skip_reason AS vectorise_skip_reason,
             count(c) AS chunk_count
      `,
      { source: DOCS_SOURCE }
    );

    const map = new Map<string, DocsPageNeo4jState>();
    for (const record of result.records) {
      const slug = record.get('slug') as string;
      const checksum = record.get('checksum');
      const chunkCountRaw = record.get('chunk_count') as Integer;
      const skipReason = record.get('vectorise_skip_reason');
      map.set(slug, {
        slug,
        checksum: typeof checksum === 'string' ? checksum : null,
        chunkCount: chunkCountRaw.toNumber(),
        embeddingsUpdatedAt: toDateTime(record.get('embeddings_updated_at')),
        lastModified: toDateTime(record.get('last_modified')),
        vectoriseStatus: typeof record.get('vectorise_status') === 'string'
          ? (record.get('vectorise_status') as string)
          : null,
        vectoriseSkippedAt: toDateTime(record.get('vectorise_skipped_at')),
        vectoriseSkipReason:
          skipReason === 'not_found' || skipReason === 'empty' || skipReason === 'no_chunks'
            ? skipReason
            : null,
      });
    }
    return map;
  } finally {
    await session.close();
  }
}

function evaluatePage(
  entry: PageSnapshotEntry,
  neo4jState: DocsPageNeo4jState | undefined
): PageVerifyLine {
  if (!neo4jState) {
    return {
      slug: entry.slug,
      status: 'fail',
      nodePresent: false,
      checksumCurrent: false,
      checksumMetadataOnly: false,
      chunkCount: 0,
      vectorisePending: false,
      vectoriseSkipped: false,
      vectoriseSkipReason: null,
    };
  }

  const checksumCurrent = isDocsChecksumCurrent(neo4jState.checksum, entry.checksum);
  const vectorisePending = isVectorisePending(
    neo4jState.embeddingsUpdatedAt,
    neo4jState.lastModified,
    neo4jState.vectoriseStatus,
    neo4jState.vectoriseSkippedAt
  );
  const vectoriseSkipped = isPageVectoriseSkipped({
    vectoriseStatus: neo4jState.vectoriseStatus,
    vectorisePending,
  });
  const chunkCount = neo4jState.chunkCount;
  const embeddingsAligned = !vectorisePending && (chunkCount > 0 || vectoriseSkipped);
  const checksumMetadataOnly = !checksumCurrent && embeddingsAligned;

  const fullySynced = checksumCurrent && embeddingsAligned;

  return {
    slug: entry.slug,
    status: fullySynced ? 'ok' : 'warn',
    nodePresent: true,
    checksumCurrent,
    checksumMetadataOnly,
    chunkCount,
    vectorisePending,
    vectoriseSkipped,
    vectoriseSkipReason: vectoriseSkipped ? neo4jState.vectoriseSkipReason : null,
  };
}

export async function runDocsPageVerification(): Promise<PageVerifyReport> {
  const snapshot = await fetchDocsSnapshot();
  const neo4jStates = await fetchDocsPagesNeo4jState();

  const sorted = [...snapshot].sort((a, b) => a.slug.localeCompare(b.slug));
  const lines: PageVerifyLine[] = [];

  let fullySynced = 0;
  let staleChecksum = 0;
  let missingFromNeo4j = 0;
  let noChunks = 0;
  let pendingVectorise = 0;

  for (const entry of sorted) {
    const line = evaluatePage(entry, neo4jStates.get(entry.slug));
    lines.push(line);

    if (!line.nodePresent) {
      missingFromNeo4j++;
    } else {
      if (!line.checksumCurrent) staleChecksum++;
      if (line.chunkCount === 0) noChunks++;
      if (line.vectorisePending) pendingVectorise++;
      if (line.status === 'ok') fullySynced++;
    }
  }

  const totalPages = sorted.length;

  return {
    lines,
    summary: {
      totalPages,
      fullySynced,
      staleChecksum,
      missingFromNeo4j,
      noChunks,
      pendingVectorise,
      needsAttention: totalPages - fullySynced,
    },
  };
}
