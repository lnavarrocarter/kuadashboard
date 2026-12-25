---
type: fixed
---

- **MongoDB masking works like MySQL's (#548):** agents may now filter and sort by a field whose name looks sensitive, such as `email`. Its value still comes back masked. Copying such a field under another name is still refused, because the copy would come back unmasked.

<!-- es -->

- **El enmascarado de MongoDB funciona como el de MySQL (#548):** los agentes ya pueden filtrar y ordenar por un campo cuyo nombre parece sensible, como `email`. Su valor sigue saliendo enmascarado. Copiar ese campo con otro nombre se sigue rechazando, porque la copia saldría sin máscara.
