/**
 * Grupează apelurile concurente într-o singură operație («group commit»): cât timp o operație rulează, cele care sosesc se adună și pornesc TOATE ÎMPREUNĂ când aceea se termină.
 * Când nu e nimic în curs, operația pornește imediat (fără întârziere adăugată). Astfel, la zeci de cereri pe secundă, o scriere cu jurnal (fsync) deservește zeci de cereri, nu una.
 * Dacă operația aruncă, TOȚI cei care au așteptat-o primesc eroarea (expeditorul reîncearcă). Logică pură, testată în `npm run check`.
 */
export function coalescer<T>(run: (items: T[]) => Promise<void>): (items: T[]) => Promise<void> {
  let running = false;
  let queue: { items: T[]; resolve: () => void; reject: (e: unknown) => void }[] = [];
  const pump = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      while (queue.length) {
        const batch = queue;
        queue = [];
        try {
          await run(batch.flatMap((b) => b.items));
          for (const b of batch) b.resolve();
        } catch (e) {
          for (const b of batch) b.reject(e);
        }
      }
    } finally {
      running = false;
    }
  };
  return (items) => new Promise<void>((resolve, reject) => {
    queue.push({ items, resolve, reject });
    void pump();
  });
}
