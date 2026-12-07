import { Plugin } from "@opencode/plugin"
import { MemoryCommands } from "./opencode/commands.ts"

export default Plugin.define({
  id: "inmemoria",
  setup: context => new MemoryCommands(context).register()
})
