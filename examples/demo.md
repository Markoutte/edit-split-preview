---
title: Markdown Viewer demo
description: A tour of what this little viewer can do
---

# Markdown Viewer

A small, native Markdown reader and editor. Everything below is rendered live
in the split preview — including **diagrams**, **math**, tables, task lists and
syntax-highlighted code.

> Open `examples/demo.md` in the app, edit it, and watch the preview update.

## Typography

Text can be *italic*, **bold**, ~~struck through~~, `inline code`, or a
[link to the Markdown spec](https://commonmark.org/). Headings get stable
anchors you can link to.

- A bullet list
- With a second item
  - and a nested item
  - another one
- Done

1. Ordered lists
2. Keep counting
3. All the way up

- [x] Split view
- [x] Mermaid diagrams
- [x] LaTeX math
- [ ] World peace

## Math

Inline math disappears into the sentence: $E = mc^2$ and
$\sum_{i=1}^{n} i = \frac{n(n+1)}{2}$.

Display math gets room to breathe:

$$
\begin{aligned}
\nabla \cdot \mathbf{E} &= \frac{\rho}{\varepsilon_0} \\
\nabla \cdot \mathbf{B} &= 0 \\
\nabla \times \mathbf{E} &= -\frac{\partial \mathbf{B}}{\partial t} \\
\nabla \times \mathbf{B} &= \mu_0 \mathbf{J}
\end{aligned}
$$

Also works with `\( \)` and `\[ \]` delimiters, plus a matrix:

\[
A = \begin{pmatrix}
1 & 2 & 3 \\
4 & 5 & 6 \\
7 & 8 & 9
\end{pmatrix}
\]

## Diagrams

```mermaid
flowchart LR
    A[Open a file] --> B{Markdown?}
    B -- yes --> C[Render preview]
    B -- no --> D[Show an error]
    C --> E{Has diagrams?}
    E -- yes --> F[Mermaid]
    E -- no --> G[Text only]
    F --> H[Enjoy]
    G --> H
```

```mermaid
sequenceDiagram
    participant U as You
    participant A as Markdown Viewer
    participant D as Disk
    U->>A: Ctrl+S
    A->>D: Write UTF-8 atomically
    D-->>A: Saved
    A-->>U: Toast notification
```

## Code

```python
from dataclasses import dataclass

@dataclass
class Note:
    title: str
    body: str

    def words(self) -> int:
        return len(self.body.split())
```

```javascript
const notes = await fetch("/notes.json").then((r) => r.json());
console.log(notes.map((note) => note.title).join(", "));
```

## Tables

| Feature      | Status | Notes                           |
| ------------ | :----: | ------------------------------- |
| Split view   |   ✅   | Draggable divider, synced scroll |
| Mermaid      |   ✅   | Cached renders                  |
| KaTeX        |   ✅   | Inline and display math         |
| HTML export  |   ✅   | Single file, local assets embedded |

## A local image

Relative paths work, too. Click the image — or any Mermaid diagram — to open
it in the zoomable, pannable viewer:

![Markdown Viewer mark](sample-image.svg)

## Details

<details>
<summary>Click to reveal</summary>

HTML inside Markdown is sanitized before it reaches the page, so scripts and
event handlers are removed. `details`, `summary`, `kbd` and friends still work.

Press <kbd>Ctrl</kbd> <kbd>2</kbd> for split view, <kbd>Ctrl</kbd>
<kbd>3</kbd> for preview only.

</details>

---

Made to stay out of your way.
