// Cómo se nombra una acción registrable ("Siembra de soja", "Gasto en gasoil").
// Fuente ÚNICA: la usan la cola de preguntas de un compuesto y la tarjeta de
// revisión de varias acciones. Si una acción no tiene rótulo acá, no es un
// registro que se pueda preparar y confirmar (crear campos, consultas…).
/**
 * Build a short context label for a queued pending item so the askPrompt
 * makes clear WHICH action is being asked about (e.g. "Venta de 2 vacas" vs
 * "Gasto en glifosato"). Without this, in a multi-pending queue the user
 * would see consecutive "¿en qué lote?" / "¿cuánto?" with no clue which
 * item each refers to.
 */
export function describeAction(command: string, data: Record<string, unknown>): string | null {
  const c = command.toLowerCase();
  const cat = (data.category as string) || (data.crop as string) || (data.product as string);
  const qty = typeof data.quantity === 'number' ? data.quantity : (typeof data.count === 'number' ? data.count : null);
  const unit = data.unit as string;
  const qtyStr = qty != null ? (unit ? `${qty} ${unit}` : `${qty}`) : '';
  switch (c) {
    case 'log_spraying': return `Fumigación${cat ? ` con ${cat}` : ''}${qtyStr ? ` (${qtyStr})` : ''}`;
    case 'log_fertilization': return `Fertilización${cat ? ` con ${cat}` : ''}${qtyStr ? ` (${qtyStr})` : ''}`;
    case 'log_tillage': return `Labranza`;
    case 'log_irrigation': return `Riego`;
    case 'sow_crop': return `Siembra${cat ? ` de ${cat}` : ''}`;
    case 'harvest_crop': return `Cosecha${cat ? ` de ${cat}` : ''}`;
    case 'log_observation': return `Observación`;
    case 'log_crop_scouting': return `Monitoreo`;
    case 'log_health_event': return `Evento sanitario${cat ? ` (${cat})` : ''}`;
    case 'log_repro_event': return `Evento reproductivo`;
    case 'log_weighing': return `Pesaje${qtyStr ? ` (${qtyStr})` : ''}`;
    case 'add_livestock': return `Alta de hacienda${cat ? ` (${qty ?? ''} ${cat})`.trim() : ''}`;
    case 'remove_livestock': return `Baja de hacienda${cat ? ` (${qty ?? ''} ${cat})`.trim() : ''}`;
    case 'transfer_livestock': return `Traslado de hacienda${cat ? ` (${qty ?? ''} ${cat})`.trim() : ''}`;
    case 'record_livestock_death': return `Muerte${cat ? ` (${qty ?? ''} ${cat})`.trim() : ''}`;
    case 'record_livestock_birth': return `Nacimiento${cat ? ` (${qty ?? ''} ${cat})`.trim() : ''}`;
    case 'adjust_livestock': return `Ajuste de hacienda${cat ? ` (${qty ?? ''} ${cat})`.trim() : ''}`;
    case 'add_stock': return `Carga de stock${cat ? ` (${cat})` : ''}`;
    case 'remove_stock': return `Descuento de stock${cat ? ` (${cat})` : ''}`;
    case 'log_income': return `Venta${cat ? ` de ${cat}` : ''}${qtyStr ? ` (${qtyStr})` : ''}`;
    case 'log_expense': return `Gasto${cat ? ` en ${cat}` : ''}`;
    case 'log_rainfall': return `Lluvia`;
    default: return null;
  }
}
