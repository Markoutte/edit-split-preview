# Mermaid diagram gallery

ESP renders fenced `mermaid` blocks locally with the bundled Mermaid runtime.
Open this file in **Split** or **Preview** mode and edit a diagram to see the
preview update.

## Flowchart

```mermaid
flowchart LR
    subgraph Sources
        md["Markdown"]
        csv["CSV / TSV"]
        dot["Graphviz DOT"]
        bin["Binary"]
    end

    subgraph App
        detect{"Detect type"}
        text["Text editor"]
        rich["Rich preview"]
        hex["Hex viewer"]
        detect --> text
        detect --> rich
        detect --> hex
    end

    subgraph Outputs
        split["Split view"]
        export["HTML export"]
        bytes["Byte editor"]
    end

    md --> detect
    csv --> detect
    dot --> detect
    bin --> detect
    text --> split
    rich --> split
    rich --> export
    hex --> bytes
    split -.-> export

    classDef source fill:#dceafd,stroke:#3584e4,color:#172033;
    classDef core fill:#fff3d6,stroke:#c58a00,color:#172033;
    classDef output fill:#dff3e4,stroke:#2e9e5b,color:#172033;
    class md,csv,dot,bin source;
    class detect,text,rich,hex core;
    class split,export,bytes output;
```

## Sequence

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant E as Editor
    participant P as Preview
    participant F as Disk

    U->>E: Type Markdown
    E->>P: Render after a short idle
    P-->>U: Updated preview
    U->>E: Save
    E->>F: Atomic write, keep EOL and encoding
    F-->>E: Write complete
    E-->>U: Clear dirty state
```

## Classes

```mermaid
classDiagram
    class Document {
        +String path
        +String kind
        +String encoding
        +save()
        +reload()
    }
    class Tab {
        +Boolean dirty
        +Boolean preview
        +String eol
    }
    class BinaryCache {
        +Number size
        +readWindow(offset, length)
        +applyEdit(offset, bytes)
    }

    Document "1" --> "1" Tab : shown in
    Tab "0..1" --> "1" BinaryCache : binary only
```

## State machine

```mermaid
stateDiagram-v2
    [*] --> Clean
    Clean --> Dirty: edit
    Dirty --> Clean: save
    Dirty --> Clean: discard
    Dirty --> Dirty: keep typing
    Clean --> [*]
```

## Gantt

```mermaid
gantt
    title ESP release plan
    dateFormat YYYY-MM-DD
    axisFormat %b %d
    section Reading
    Markdown preview      :done, md, 2026-01-05, 10d
    CSV tables and charts :done, csv, 2026-01-12, 12d
    section Editing
    Split view polish     :active, split, 2026-01-20, 8d
    HTML page preview     :html, 2026-02-02, 10d
    Binary byte editor    :bin, after html, 7d
    section Release
    Documentation         :docs, 2026-02-20, 5d
    Installers            :rel, 2026-02-25, 4d
```

## Pie

```mermaid
pie showData
    title Example workspace by file type
    "Markdown" : 48
    "CSV" : 18
    "todo.txt" : 12
    "Graphviz DOT" : 10
    "HTML" : 8
    "Binary" : 4
```
