export function createSelfMemToolkit(mem, {
  agentId = 'main', getSourceContext = () => ({ excludeAgent: agentId }),
} = {}) {
  void getSourceContext;
  const declarations = [
    { name: 'self_memory_patch', call: (args) => mem.patchSelf(args) },
    { name: 'mem_ledger', call: (args) => mem.readLedger(args) },
    { name: 'mem_note', call: (args) => mem.addNote(args) },
    { name: 'mem_search', call: (args) => mem.search(args) },
    { name: 'mem_read', call: (args) => mem.readRef(args?.ref) },
  ];

  const byName = new Map(declarations.map((t) => [t.name, t]));
  return {
    declarations,
    async call(name, args = {}) {
      const tool = byName.get(name);
      if (!tool) throw Object.assign(new Error(`Unknown memory tool: ${name}`), { code: 'UNKNOWN_TOOL' });
      return tool.call(args);
    },
  };
}
