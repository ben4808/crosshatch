import React, { useEffect, useRef, useState } from "react";
import ClassifyModal, { ClassifyRow } from "../components/FillView/ClassifyModal";
import { chalFetch } from "../lib/chalApi";
import "./ImproverApp.scss";

const IMPROVER_TIMEOUT_MS = 11 * 60 * 1000;
const QUERY_BATCHES = 10;

const STEPS = [
  { id: "entryParser", label: "Entry parser" },
  { id: "unityGenerator", label: "Unity generator" },
  { id: "familiarityGenerator", label: "Familiarity generator" },
  { id: "qualityGenerator", label: "Quality generator" },
] as const;

const BUCKET_FIELDS = [
  "classification",
  "unityBucket",
  "familiarityBucket",
  "qualityBucket",
  "crosswordBucket",
  "unpleasant",
] as const;

type BucketField = typeof BUCKET_FIELDS[number];
type Buckets = Record<BucketField, string>;

interface SecondaryClass {
  secondaryClass: string;
  secondaryDisplay: string;
  secondaryBaseForm?: string;
  unityBucket?: string;
  familiarityBucket?: string;
}

interface EntryState {
  entry: string;
  lang: string;
  humanReviewed: boolean;
  displayText: string;
  classification: string;
  baseForm: string;
  unityBucket: string;
  familiarityBucket: string;
  qualityBucket: string;
  crosswordBucket: string;
  unpleasant: string;
  secondaryClasses: SecondaryClass[];
}

interface ImproverRow {
  state: EntryState;
  manual: Buckets;
  manualDisplay: string;
  notes: string;
}

interface BatchPool {
  batches: ImproverRow[][];
  index: number;
}

const EMPTY_POOL: BatchPool = { batches: [], index: 0 };

const COLUMN_LABELS: Array<[BucketField, string]> = [
  ["classification", "Classification"],
  ["unityBucket", "Unity"],
  ["familiarityBucket", "Familiarity"],
  ["qualityBucket", "Quality"],
  ["crosswordBucket", "Crossword"],
  ["unpleasant", "Unpleasant"],
];

function bucketsOf(state: EntryState): Buckets {
  return {
    classification: state.classification || "",
    unityBucket: state.unityBucket || "",
    familiarityBucket: state.familiarityBucket || "",
    qualityBucket: state.qualityBucket || "",
    crosswordBucket: state.crosswordBucket || "",
    unpleasant: state.unpleasant || "",
  };
}

function rowFromQuery(entry: EntryState): ImproverRow {
  return {
    state: {
      ...entry,
      secondaryClasses: entry.secondaryClasses || [],
    },
    manual: bucketsOf(entry),
    manualDisplay: entry.displayText || "",
    notes: "",
  };
}

function mergeStep(row: ImproverRow, next: EntryState): ImproverRow {
  const previous = bucketsOf(row.state);
  const upcoming = bucketsOf(next);
  const manual = { ...row.manual };
  for (const field of BUCKET_FIELDS) {
    if ((row.manual[field] || "") === (previous[field] || "")) {
      manual[field] = upcoming[field];
    }
  }
  const manualDisplay = (row.manualDisplay || "") === (row.state.displayText || "")
    ? (next.displayText || "")
    : row.manualDisplay;
  return {
    state: next,
    manual,
    manualDisplay,
    notes: row.notes,
  };
}

function sameEntry(a: string, b: string): boolean {
  return a.trim().toUpperCase() === b.trim().toUpperCase();
}

function applyClassify(row: ImproverRow, saved: ClassifyRow): ImproverRow {
  return {
    ...row,
    manualDisplay: saved.displayText,
    manual: {
      classification: saved.classification,
      unityBucket: saved.unityBucket,
      familiarityBucket: saved.familiarityBucket,
      qualityBucket: saved.qualityBucket,
      crosswordBucket: saved.crosswordBucket,
      unpleasant: saved.unpleasant,
    },
    state: {
      ...row.state,
      humanReviewed: saved.isReviewed,
    },
  };
}

function changed(manual: string, ai: string): boolean {
  return (manual || "") !== (ai || "");
}

function addReadyBatches(pool: BatchPool, batches: ImproverRow[][]): BatchPool {
  const ready = batches.filter((batch) => batch.length > 0);
  if (ready.length === 0) return pool;
  return {
    batches: [...pool.batches, ...ready],
    index: pool.batches.length === 0 ? 0 : pool.index,
  };
}

function currentBatch(pool: BatchPool): ImproverRow[] {
  return pool.batches[pool.index] ?? [];
}

function replaceCurrentBatch(pool: BatchPool, rows: ImproverRow[]): BatchPool {
  if (pool.index < 0 || pool.index >= pool.batches.length) return pool;
  const batches = pool.batches.slice();
  batches[pool.index] = rows;
  return { ...pool, batches };
}

async function postJson(path: string, body: unknown): Promise<any> {
  const res = await chalFetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }, IMPROVER_TIMEOUT_MS);
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(payload.error || `Request failed (${res.status})`);
  }
  return payload;
}

async function classifyEntries(entries: EntryState[]): Promise<ImproverRow[]> {
  let states = entries;
  let classified = entries.map(rowFromQuery);
  for (const step of STEPS) {
    const result = await postJson("/improver/step", { step: step.id, entries: states });
    states = (result.entries || []) as EntryState[];
    const byKey = new Map(states.map((entry) => [`${entry.lang}\0${entry.entry}`, entry]));
    classified = classified.map((row) => {
      const next = byKey.get(`${row.state.lang}\0${row.state.entry}`);
      return next ? mergeStep(row, next) : row;
    });
  }
  return classified;
}

export default function ImproverApp() {
  const [pool, setPool] = useState<BatchPool>(EMPTY_POOL);
  const [classifying, setClassifying] = useState(0);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [classifyWords, setClassifyWords] = useState<string[] | undefined>(undefined);
  const poolRef = useRef(pool);
  const classifyingRef = useRef(0);
  const seenRef = useRef(new Set<string>());

  function updatePool(next: BatchPool) {
    poolRef.current = next;
    setPool(next);
  }

  function takeUnique(entries: EntryState[]): EntryState[] {
    const unique: EntryState[] = [];
    for (const entry of entries) {
      const key = `${entry.lang}\0${entry.entry}`;
      if (seenRef.current.has(key)) continue;
      seenRef.current.add(key);
      unique.push(entry);
    }
    return unique;
  }

  useEffect(() => {
    document.title = "Improver";
    document.body.classList.add("mc-body");
    return () => {
      document.body.classList.remove("mc-body");
    };
  }, []);

  async function onQuery() {
    setError("");
    classifyingRef.current += QUERY_BATCHES;
    setClassifying(classifyingRef.current);
    setStatus(`Classifying ${QUERY_BATCHES} batches…`);
    try {
      const settled = await Promise.allSettled(
        Array.from({ length: QUERY_BATCHES }, async () => {
          const body = await postJson("/improver/query", {});
          const queried = takeUnique((body.entries || []) as EntryState[]);
          if (queried.length === 0) return [] as ImproverRow[];
          return classifyEntries(queried);
        }),
      );
      const ready: ImproverRow[][] = [];
      const failures: string[] = [];
      for (const result of settled) {
        if (result.status === "fulfilled") {
          if (result.value.length > 0) ready.push(result.value);
        } else {
          const reason = result.reason;
          failures.push(reason instanceof Error && reason.message ? reason.message : String(reason));
        }
      }
      if (ready.length > 0) {
        updatePool(addReadyBatches(poolRef.current, ready));
      }
      classifyingRef.current = Math.max(0, classifyingRef.current - QUERY_BATCHES);
      setClassifying(classifyingRef.current);
      if (failures.length > 0) {
        setError(`${failures.length} batch${failures.length === 1 ? "" : "es"} failed: ${failures[0]}`);
      }
      if (classifyingRef.current > 0) {
        setStatus(`Classifying ${classifyingRef.current} more batches…`);
      } else if (failures.length > 0) {
        setStatus("");
      } else if (poolRef.current.batches.length === 0) {
        setStatus("No English entries found.");
      } else {
        setStatus("Classification finished.");
      }
    } catch (err) {
      classifyingRef.current = Math.max(0, classifyingRef.current - QUERY_BATCHES);
      setClassifying(classifyingRef.current);
      setStatus("");
      setError(err instanceof Error && err.message ? err.message : String(err));
    }
  }

  function moveBatch(delta: number) {
    const current = poolRef.current;
    const index = current.index + delta;
    if (index < 0 || index >= current.batches.length) return;
    updatePool({ ...current, index });
  }

  function onSubmit() {
    const submitted = currentBatch(poolRef.current);
    if (submitted.length === 0) return;
    setError("");
    void postJson("/improver/submit", {
      entries: submitted.map((row) => ({
        entry: row.state.entry,
        displayText: row.manualDisplay || row.state.displayText || row.state.entry,
        ai: bucketsOf(row.state),
        manual: row.manual,
        notes: row.notes,
      })),
    }).then(() => {
      if (classifyingRef.current === 0) setStatus("Updated improver notes.");
    }).catch((err) => {
      setStatus("");
      setError(err instanceof Error && err.message ? err.message : String(err));
    });
  }

  const rows = currentBatch(pool);
  const queried = rows.length > 0;

  return (
    <div className="mc-app">
      <header className="im-header">
        <button
          className="mc-primary"
          type="button"
          onClick={() => { void onQuery(); }}
        >
          {classifying > 0 && !queried ? "Classifying…" : "Query"}
        </button>
        <button
          className="mc-secondary"
          type="button"
          onClick={() => setClassifyWords(rows.map((row) => row.state.entry))}
          disabled={!queried}
        >
          Classify
        </button>
        <button
          className="mc-secondary"
          type="button"
          onClick={onSubmit}
          disabled={!queried}
        >
          Submit
        </button>
        {queried && (
          <span className="im-batch-nav">
            <button
              className="im-nav"
              type="button"
              aria-label="Previous batch"
              disabled={pool.index <= 0}
              onClick={() => moveBatch(-1)}
            >
              ←
            </button>
            <span className="im-batch">Batch {pool.index + 1} of {pool.batches.length}</span>
            <button
              className="im-nav"
              type="button"
              aria-label="Next batch"
              disabled={pool.index >= pool.batches.length - 1}
              onClick={() => moveBatch(1)}
            >
              →
            </button>
          </span>
        )}
      </header>
      <p className={error ? "im-status im-error" : "im-status"} role="status">
        {error || status || "Press Query to classify 10 batches of English entries."}
      </p>
      {queried && (
        <p className="im-hint">
          The top row includes manual edits. Changes from the queried and AI values are in dark red.
          The bottom row is the value from the query, plus AI updates.
        </p>
      )}
      <div className="im-table-wrap">
        {queried && (
          <table className="im-table">
            <thead>
              <tr>
                <th>Entry</th>
                <th></th>
                {COLUMN_LABELS.map(([, label]) => <th key={label}>{label}</th>)}
                <th>Notes</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const ai = bucketsOf(row.state);
                const label = row.manualDisplay || row.state.displayText || row.state.entry;
                const labelChanged = changed(row.manualDisplay, row.state.displayText);
                return (
                  <React.Fragment key={`${row.state.lang}\0${row.state.entry}`}>
                    <tr className="im-pair">
                      <td className="im-entry" rowSpan={2}>
                        <span className={labelChanged ? "im-changed" : undefined}>{label}</span>
                        {row.state.humanReviewed && <span className="im-reviewed">Reviewed</span>}
                      </td>
                      <td className="im-source">Manual</td>
                      {COLUMN_LABELS.map(([field]) => (
                        <td
                          key={field}
                          className={changed(row.manual[field], ai[field]) ? "im-changed" : undefined}
                        >
                          {row.manual[field]}
                        </td>
                      ))}
                      <td rowSpan={2}>
                        <textarea
                          className="im-notes"
                          value={row.notes}
                          aria-label={`Notes for ${label}`}
                          onChange={(event) => {
                            const value = event.target.value;
                            const current = poolRef.current;
                            updatePool(replaceCurrentBatch(current, currentBatch(current).map((item) => (
                              item.state.entry === row.state.entry && item.state.lang === row.state.lang
                                ? { ...item, notes: value }
                                : item
                            ))));
                          }}
                        />
                      </td>
                    </tr>
                    <tr>
                      <td className="im-source">Pipeline</td>
                      {COLUMN_LABELS.map(([field]) => (
                        <td key={field}>{ai[field]}</td>
                      ))}
                    </tr>
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
      {classifyWords && (
        <ClassifyModal
          fillWords={classifyWords}
          seeds={rows.map((row) => ({
            fillWord: row.state.entry,
            displayText: row.manualDisplay,
            ...row.manual,
            unpleasant: row.manual.unpleasant as ClassifyRow["unpleasant"],
            isReviewed: row.state.humanReviewed,
          }))}
          onClose={() => setClassifyWords(undefined)}
          onSavedRows={(saved) => {
            const current = poolRef.current;
            updatePool(replaceCurrentBatch(current, currentBatch(current).map((row) => {
              const match = saved.find((item) => sameEntry(item.entry || item.fillWord, row.state.entry));
              return match ? applyClassify(row, match) : row;
            })));
          }}
        />
      )}
    </div>
  );
}
