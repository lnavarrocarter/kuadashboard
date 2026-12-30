---
type: fixed
---

- **Query editor limits (#628):** in Redis and Valkey, **Next page** after `SCAN`, `HSCAN`, `SSCAN` or `ZSCAN` no longer skips keys when a page held more than the row limit: the page is shown whole. In Firestore, `limit(n).count()` counts no further than `n`, instead of the whole collection. In MongoDB, `limit(0)` means no limit, as in mongosh, instead of an error.

<!-- es -->

- **Límites del editor de consultas (#628):** en Redis y Valkey, **Página siguiente** después de `SCAN`, `HSCAN`, `SSCAN` o `ZSCAN` ya no se salta claves cuando una página traía más que el límite de filas: la página se muestra entera. En Firestore, `limit(n).count()` cuenta solo hasta `n`, en vez de toda la colección. En MongoDB, `limit(0)` significa sin límite, como en mongosh, en vez de dar un error.
