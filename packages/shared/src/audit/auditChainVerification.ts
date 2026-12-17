import {
  AUDIT_DIGEST_VERSION,
  createAuditRecordDigest,
  hashAuditRecordDigest,
  computeAuditChainHash,
  type AuditRecordDigest,
  type AuditChainVerification
} from "./auditDigest.js";

/**
 * Stored audit chain record with hash chain information.
 */
export type StoredAuditChainRecord = {
  sequenceNumber: number;
  record: AuditRecordDigest;
  recordHash: string;
  chainHash: string;
  predecessorHash: string;
  createdAt: string;
};

/**
 * Verifies the integrity of an audit chain by checking:
 * 1. Each record's hash is correctly computed from its digest
 * 2. Each record's chain hash correctly links to its predecessor
 * 3. No records are missing (gap detection)
 * 4. Version consistency across the chain
 */
export class AuditChainVerifier {
  /**
   * Verify a complete audit chain starting from genesis.
   * Returns verification result with any detected anomalies.
   */
  static verifyChain(records: StoredAuditChainRecord[]): AuditChainVerification {
    if (records.length === 0) {
      return { isValid: true };
    }

    // Check genesis record (sequence 1) starts with GENESIS predecessor hash
    const genesisRecord = records[0];
    if (genesisRecord.sequenceNumber !== 1) {
      return {
        isValid: false,
        brokenAt: {
          recordId: genesisRecord.record.id,
          sequenceNumber: genesisRecord.sequenceNumber,
          expectedHash: "GENESIS",
          actualHash: genesisRecord.predecessorHash
        }
      };
    }

    if (genesisRecord.predecessorHash !== "GENESIS") {
      return {
        isValid: false,
        brokenAt: {
          recordId: genesisRecord.record.id,
          sequenceNumber: 1,
          expectedHash: "GENESIS",
          actualHash: genesisRecord.predecessorHash
        }
      };
    }

    // Verify genesis record hash
    if (!this.verifyRecordHash(genesisRecord.record, genesisRecord.recordHash)) {
      return {
        isValid: false,
        brokenAt: {
          recordId: genesisRecord.record.id,
          sequenceNumber: 1,
          expectedHash: hashAuditRecordDigest(genesisRecord.record),
          actualHash: genesisRecord.recordHash
        }
      };
    }

    // Verify genesis chain hash
    if (!this.verifyChainHash(genesisRecord, "GENESIS")) {
      return {
        isValid: false,
        brokenAt: {
          recordId: genesisRecord.record.id,
          sequenceNumber: 1,
          expectedHash: computeAuditChainHash(genesisRecord.recordHash, "GENESIS", 1),
          actualHash: genesisRecord.chainHash
        }
      };
    }

    let previousChainHash = genesisRecord.chainHash;
    let previousVersion = genesisRecord.record.version;

    // Verify remaining records
    for (let i = 1; i < records.length; i++) {
      const current = records[i];
      const previous = records[i - 1];

      // Check sequence continuity
      const expectedSequence = previous.sequenceNumber + 1;
      if (current.sequenceNumber !== expectedSequence) {
        return {
          isValid: false,
          missingRecords: [
            {
              gap: [previous.sequenceNumber + 1, current.sequenceNumber - 1],
              reason: "deletion"
            }
          ]
        };
      }

      // Check version consistency
      if (current.record.version !== previousVersion) {
        return {
          isValid: false,
          versionGap: {
            before: previousVersion,
            after: current.record.version
          }
        };
      }

      // Verify record hash
      if (!this.verifyRecordHash(current.record, current.recordHash)) {
        return {
          isValid: false,
          brokenAt: {
            recordId: current.record.id,
            sequenceNumber: current.sequenceNumber,
            expectedHash: hashAuditRecordDigest(current.record),
            actualHash: current.recordHash
          }
        };
      }

      // Verify predecessor link (current should link to previous chain hash)
      if (current.predecessorHash !== previousChainHash) {
        return {
          isValid: false,
          brokenAt: {
            recordId: current.record.id,
            sequenceNumber: current.sequenceNumber,
            expectedHash: previousChainHash,
            actualHash: current.predecessorHash
          }
        };
      }

      // Verify chain hash
      if (!this.verifyChainHash(current, previousChainHash)) {
        return {
          isValid: false,
          brokenAt: {
            recordId: current.record.id,
            sequenceNumber: current.sequenceNumber,
            expectedHash: computeAuditChainHash(
              current.recordHash,
              previousChainHash,
              current.sequenceNumber
            ),
            actualHash: current.chainHash
          }
        };
      }

      previousChainHash = current.chainHash;
    }

    return { isValid: true };
  }

  /**
   * Verify a single record's hash is correctly computed.
   */
  private static verifyRecordHash(digest: AuditRecordDigest, storedHash: string): boolean {
    const computedHash = hashAuditRecordDigest(digest);
    return computedHash === storedHash;
  }

  /**
   * Verify a chain link is correctly computed.
   */
  private static verifyChainHash(
    record: StoredAuditChainRecord,
    predecessorHash: string
  ): boolean {
    const computedHash = computeAuditChainHash(
      record.recordHash,
      predecessorHash,
      record.sequenceNumber
    );
    return computedHash === record.chainHash;
  }

  /**
   * Check if a record was present in the chain at a specific sequence number.
   * Does not fully verify the entire chain, only the specific record position.
   */
  static verifyRecordPresence(
    record: StoredAuditChainRecord,
    previousChainHash: string
  ): boolean {
    return this.verifyChainHash(record, previousChainHash);
  }
}
