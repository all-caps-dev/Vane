import BaseEmbedding from "../models/base/embedding";
import UploadManager from "./manager";
import computeSimilarity from "../utils/computeSimilarity";
import { Chunk } from "../types";

type UploadStoreParams = {
    embeddingModel: BaseEmbedding<any>;
    fileIds: string[];
}

type StoreRecord = {
    embedding: number[];
    content: string;
    fileId: string;
    metadata: Record<string, any>
}

class UploadStore {
    embeddingModel: BaseEmbedding<any>;
    fileIds: string[];
    records: StoreRecord[] = [];

    constructor(private params: UploadStoreParams) {
        this.embeddingModel = params.embeddingModel;
        this.fileIds = params.fileIds;
        this.initializeStore()
    }

    initializeStore() {
        new Set(this.fileIds).forEach((fileId) => {
            const file = UploadManager.getFile(fileId)

            if (!file) {
                throw new Error(`File with ID ${fileId} not found`);
            }

            const chunks = UploadManager.getFileChunks(fileId);

            this.records.push(...chunks.map((chunk, chunkIndex) => ({
                embedding: chunk.embedding,
                content: chunk.content,
                fileId: fileId,
                metadata: {
                    fileName: file.name,
                    title: file.name,
                    url: `file_id://${file.id}`,
                    // Position in the file's stored chunks; uploads_search
                    // builds the passage's stable chunkId from it.
                    chunkIndex,
                    uploadedAt: file.uploadedAt,
                }
            })))
        })
    }

    async query(queries: string[], topK: number): Promise<Chunk[]> {
        const queryEmbeddings = await this.embeddingModel.embedText(queries)

        // Each stored passage has one record across all query rankings.
        // Scores can tie between passages and vary between queries.
        const fusedScores = new Map<StoreRecord, number>();
        const k = 60;
        for (const query of queryEmbeddings) {
            const ranked = this.records
                .map(record => ({ record, score: computeSimilarity(query, record.embedding) }))
                .sort((a, b) => b.score - a.score);

            ranked.forEach(({ record, score }, index) => {
                const contribution = score / (index + 1 + k);
                fusedScores.set(record, (fusedScores.get(record) ?? 0) + contribution);
            });
        }

        return Array.from(fusedScores)
            .sort((a, b) => b[1] - a[1])
            .slice(0, topK)
            .map(([record]) => ({
                content: record.content,
                metadata: { ...record.metadata, fileId: record.fileId },
            }));
    }

    static getFileData(fileIds: string[]): { fileName: string; initialContent: string }[] {
        const filesData: { fileName: string; initialContent: string }[] = [];

        fileIds.forEach((fileId) => {
            const file = UploadManager.getFile(fileId)

            if (!file) {
                throw new Error(`File with ID ${fileId} not found`);
            }

            const chunks = UploadManager.getFileChunks(fileId);

            filesData.push({
                fileName: file.name,
                initialContent: chunks.slice(0, 3).map(c => c.content).join('\n---\n'),
            })
        })

        return filesData
    }
}

export default UploadStore