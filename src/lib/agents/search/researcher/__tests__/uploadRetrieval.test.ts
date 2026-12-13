import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import UploadManager from '@/lib/uploads/manager';
import { sourceIdFor } from '@/lib/evidence';
import { Tracer } from '@/lib/trace';
import uploadsSearchAction from '../actions/uploadsSearch';

vi.mock('@/lib/config/serverRegistry', () => ({
  getEvidenceBudget: () => 1,
  getRerankerKind: () => 'embedding',
}));

it('offers equally similar stored passages to the reranker with their original file positions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vane-uploads-'));
  const originalDir = UploadManager.uploadsDir;
  const originalRecordPath = UploadManager.uploadedFilesRecordPath;
  UploadManager.uploadsDir = dir;
  UploadManager.uploadedFilesRecordPath = join(dir, 'uploaded_files.json');
  try {
    const question = 'What do cats eat?';
    const file = new File(
      ['## Exercise\nDogs need walks.\n\n## Diet\nCats eat fish.'],
      'pets.txt',
      { type: 'text/plain' },
    );
    // The stored sections tie on both retrieval queries. Only the rerank
    // against the standalone question puts the second section first.
    const embedText = vi
      .fn<(texts: string[]) => Promise<number[][]>>()
      .mockResolvedValueOnce([
        [1, 0],
        [1, 0],
      ]) // upload sections
      .mockResolvedValueOnce([
        [1, 0],
        [0, 1],
      ]) // retrieval queries
      .mockResolvedValueOnce([
        [0, 1],
        [1, 0],
        [0, 1],
      ]); // question + passages
    type Config = Parameters<typeof uploadsSearchAction.execute>[1];
    const embedding = { embedText } as unknown as Config['embedding'];
    const uploads = new UploadManager({ embeddingModel: embedding });
    const [{ fileId }] = await uploads.processFiles([file]);
    const out = await uploadsSearchAction.execute(
      { queries: ['pets', 'care'] },
      {
        embedding,
        session: {
          trace: new Tracer('off'),
          getBlock: () => undefined,
        } as unknown as Config['session'],
        llm: {} as Config['llm'],
        mode: 'balanced',
        researchBlockId: 'research',
        fileIds: [fileId],
        question,
      },
    );
    if (out.type !== 'search_results') throw new Error('wrong output');

    expect(embedText).toHaveBeenCalledWith([
      question,
      'pets.txt\nExercise\nDogs need walks.',
      'pets.txt\nDiet\nCats eat fish.',
    ]);
    expect(out.results).toHaveLength(1);
    expect(out.results[0]).toMatchObject({
      content: 'Diet\nCats eat fish.',
      metadata: {
        url: `file_id://${fileId}`,
        sourceKind: 'upload',
        chunkId: `${sourceIdFor(`file_id://${fileId}`)}:c1`,
      },
    });
  } finally {
    UploadManager.uploadsDir = originalDir;
    UploadManager.uploadedFilesRecordPath = originalRecordPath;
    rmSync(dir, { recursive: true, force: true });
  }
});
