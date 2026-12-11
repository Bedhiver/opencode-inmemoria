import { projectNotes } from "../memory/notes.ts"

class ProjectMap {
  hasAnnotatedTree(markdown: string) {
    const tree = /^## Project map\r?\n\s*```(?:text|plaintext)?\r?\n([\s\S]*?)^```\s*$/m.exec(markdown)?.[1]
    return Boolean(tree && /^[ |]*(?:\|-- |`-- )\S/m.test(tree))
  }

  findNotePath(notes: Map<string, string>) {

    for (const [notePath, markdown] of notes) {

      if (projectNotes.isCoreSubjectPath(notePath) && this.hasAnnotatedTree(markdown)) return notePath

    }

    return undefined
  }
}

export const projectMap = new ProjectMap()
