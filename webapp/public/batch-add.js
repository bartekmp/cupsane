// Adds discovered printers one at a time. No DOM here, so it can be unit-tested.

// The probe takes host, plus :port only when it is not the IPP default.
export function addressOf(printer) {
  return printer.port === 631 ? printer.address : `${printer.address}:${printer.port}`;
}

// probe(address) -> { uri, suggestedName }; add(name, uri) throws on failure.
// onState(printer, 'adding' | 'added' | 'failed', err) reports each step.
// A failure does not stop the rest; isCancelled() is checked before each printer.
// Returns the names of the queues that were added.
export async function addDiscovered(printers, {
  probe, add, isCancelled, onState,
}) {
  const addedNames = [];
  for (const printer of printers) {
    if (isCancelled()) {
      break;
    }
    onState(printer, 'adding');
    try {
      const found = await probe(addressOf(printer));
      await add(found.suggestedName, found.uri);
      addedNames.push(found.suggestedName);
      onState(printer, 'added');
    } catch (err) {
      onState(printer, 'failed', err);
    }
  }
  return addedNames;
}
