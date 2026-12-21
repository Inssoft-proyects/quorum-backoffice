# InecConecta — design system

Tokens y componentes tomados de las fuentes del proyecto. Cada entrada nombra su origen.
Ningún valor de este documento es inventado.

## Sources

| Grupo | Archivo | Líneas |
| --- | --- | --- |
| Tokens de color, tipografía, radios y spacing de la app | `apps/web/app/globals.css` | `@theme` 35–107, spacing 139–149, dark 119–135 |
| Tokens de la maqueta InecConecta | `diseno/maqueta_Inec/Inec/css/tokens.css` | 3–49 |
| Clases de componentes de la app | `apps/web/app/globals.css` | `@layer components` 193–3612 |
| Clases de componentes de la maqueta | `diseno/maqueta_Inec/Inec/css/components.css`, `credential-inventory.css` | — |

## Colors — light

| Token | Valor | Uso | Source |
| --- | --- | --- | --- |
| `--color-primary-500` | `#ab8620` | Marca, acciones primarias, estados seleccionados | globals.css:36 |
| `--color-primary-600` | `#8f6e18` | Hover de acción primaria | globals.css:37 |
| `--color-primary-700` | `#6f5510` | Texto de botón primario (4.76:1 sobre blanco) | globals.css:39 |
| `--color-secondary-500` | `#358456` | Acento, iconos activos, acción secundaria | globals.css:65 |
| `--color-secondary-600` | `#133217` | Selección de texto, acento oscuro | globals.css:66 |
| `--color-text-primary` | `#292929` | Títulos y cuerpo | globals.css:67 |
| `--color-text-muted` | `#595959` | Texto auxiliar y metadatos | globals.css:68 |
| `--color-text-muted-bold` | `#5f5f5f` | Labels con mayor énfasis | globals.css:69 |
| `--color-text-muted-strong` | `#555555` | Texto secundario fuerte | globals.css:98 |
| `--color-ink` | `#212121` | Tinta de mayor contraste | globals.css:100 |
| `--color-feedback-success` | `#03bb35` | Confirmaciones y checks | globals.css:70 |
| `--color-success-bg` | `#e9f8ee` | Fondo de estado exitoso | globals.css:71 |
| `--color-success-text` | `#176d35` | Texto de estado exitoso | globals.css:72 |
| `--color-assigned-border` | `#27566f59` | Borde de chip asignado | globals.css:73 |
| `--color-assigned-text` | `#27566f` | Texto de chip asignado | globals.css:74 |
| `--color-assigned-tint` | `rgb(39 86 111 / 5%)` | Fondo de celda asignada | globals.css:57 |
| `--color-alert-error-bg` | `#ffe5e9` | Fondo de alerta de error | globals.css:75 |
| `--color-alert-error-text` | `#ac000e` | Texto e icono de error | globals.css:76 |
| `--color-alert-warning-bg` | `#fff5e6` | Fondo de alerta preventiva | globals.css:77 |
| `--color-alert-warning-text` | `#723d19` | Texto e icono de alerta preventiva | globals.css:78 |
| `--color-focus` / `--color-focus-ring` | `#005fcc` | Outline y anillo de foco | globals.css:79, 99 |
| `--color-focus-halo` | `rgb(0 95 204 / 18%)` | Halo de foco | globals.css:63 |
| `--color-page` | `#f6f7f6` | Fondo de página | globals.css:80 |
| `--color-surface-subtle` | `#f1f4f1` | Superficie sutil (encabezados de tabla) | globals.css:81 |
| `--color-background` / `--color-card` / `--color-popover` | `#ffffff` | Superficie base, tarjetas y popovers | globals.css:102–115 |
| `--color-muted` | `#f5f5f5` | Fondo de filas/estados neutros | globals.css:111 |
| `--color-table-hover` | `#fafcfa` | Hover de fila de tabla | globals.css:100 |
| `--color-border` | `#d9dfd9` | Borde por defecto | globals.css:104 |
| `--color-border-strong` | `#aeb9ae` | Borde de mayor contraste | globals.css:82 |
| `--color-input` / `--color-control-border` | `#767676` | Borde de controles de formulario | globals.css:105, 101 |
| `--color-disabled-bg` | `#e8e8e8` | Fondo deshabilitado | globals.css:83 |
| `--color-disabled-text` | `#666666` | Texto deshabilitado | globals.css:84 |
| `--color-illustration-fill-soft` | `#e4ebe8` | Relleno de ilustraciones | globals.css:64 |
| `--color-illustration-fill-mid` | `#c8cfcb` | Relleno medio de ilustraciones | globals.css:64 |
| `--color-illustration-stroke` | `#7c8580` | Trazo de ilustraciones | globals.css:64 |

Sombras de color (`globals.css:40–62`): `--color-shadow-4/6/8/12/16/18`, `--color-shade-5/6/10/12/18`,
`--color-secondary-ring`, `--color-secondary-hover`, `--color-secondary-border`, `--color-on-dark-88/70/22`,
`--color-neutral-tint`.

## Colors — dark

Activados por `html[data-theme='dark']` (`globals.css:119–135`).

| Token | Valor | Uso |
| --- | --- | --- |
| `--color-background` | `#1a1a1a` | Fondo de página |
| `--color-foreground` | `#f5f5f5` | Texto principal |
| `--color-border` | `#404040` | Borde |
| `--color-input` | `#404040` | Borde de controles |
| `--color-card` | `#262626` | Superficie de tarjeta |
| `--color-card-foreground` | `#f5f5f5` | Texto sobre tarjeta |
| `--color-muted` | `#2d2d2d` | Superficie neutra |
| `--color-muted-foreground` | `#a3a3a3` | Texto auxiliar |
| `--color-popover` | `#262626` | Popover |
| `--color-popover-foreground` | `#f5f5f5` | Texto de popover |
| `--color-text-muted-strong` | `#c2c2c2` | Texto secundario fuerte |
| `--color-focus-ring` | `#78b7ff` | Anillo de foco |

## Typography

| Token | Valor | Source |
| --- | --- | --- |
| `--font-family-base` / `--font-sans` | `'Montserrat', system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif` | globals.css:105–107 |
| `--font-size-xs` | `0.75rem` | tokens.css:32, globals.css:145 |
| `--font-size-sm` | `0.875rem` | tokens.css:33, globals.css:146 |
| `--font-size-base` | `1rem` | tokens.css:34 |
| `--font-size-lg` | `1.125rem` | tokens.css:35 |
| `--font-size-xl` | `1.5rem` | tokens.css:36 |
| `--font-size-2xl` | `2rem` | tokens.css:37, globals.css:149 |

Cuerpo: `line-height: 1.5`, `letter-spacing: 0`, `-webkit-font-smoothing: antialiased` (tokens.css:62–74).

## Spacing

| Token | Valor |
| --- | --- |
| `--space-1` | `0.25rem` |
| `--space-2` | `0.5rem` |
| `--space-3` | `0.75rem` |
| `--space-4` | `1rem` |
| `--space-5` | `1.25rem` |
| `--space-6` | `1.5rem` |
| `--space-8` | `2rem` |
| `--space-10` | `2.5rem` |

Source: `tokens.css:39–47`, `globals.css:142–149`. `--content-max: 90rem` (tokens.css:51).

## Radius

| Token | Valor | Source |
| --- | --- | --- |
| `--radius-sm` | `4px` (`0.25rem` en la maqueta) | globals.css:109, tokens.css:48 |
| `--radius-md` | `8px` (`0.5rem` en la maqueta) | globals.css:110, tokens.css:49 |
| `--radius-lg` | `12px` | globals.css:111 |

## Shadows

| Token | Valor | Source |
| --- | --- | --- |
| `--shadow-surface` | `0 0.0625rem 0.125rem rgb(41 41 41 / 8%), 0 0.25rem 1rem rgb(41 41 41 / 6%)` | tokens.css:50 |

## Focus and motion rules

- `:focus-visible` en `button` y `[tabindex]`: `outline: 3px solid var(--color-focus); outline-offset: 0.125rem` (tokens.css:52, 78–82).
- `@media (prefers-reduced-motion: reduce)`: transiciones a `0.01ms` (tokens.css:86–92).

## Components

Reglas de componentes de la app en `@layer components` (`apps/web/app/globals.css:193`):

| Grupo | Clases | Source |
| --- | --- | --- |
| Shell de inventario | `.inventory-page` (ancho `min(100%, 90rem)`), `.inventory-header`, `.metrics-section`, `.metrics-grid` | globals.css:195–300 |
| Métricas | `.metric-card`, `.metric-card--attention`, `.metric-card--with-chart`, `.metric-bar` | globals.css:303, 528 |
| Chips y estados | `.chip`, `.chip--available`, `.chip--assigned`, `.chip--warning`, `.chip--danger`, `.status-chip` | globals.css:555–592, 3480 |
| Credenciales | `.id-badge`, `.credential-mask`, `.privacy-chip`, `.privacy-chip--revealed`, `.credential-cell` | globals.css:594–645, 818 |
| Alertas | `.app-alert`, `.app-alert--success` | globals.css:646–663, 3485 |
| Tabla | `.table-shell`, `.table-scroll`, `.data-table`, `.sortable-header`, `.sort-button`, `.sort-icon`, `.table-pagination`, `.pagination-button` | globals.css:721–930, 3410 |
| Búsqueda y filtros | `.inventory-search`, `.custom-select` | globals.css:932, 1402 |
| Formularios | `.form-field`, `.field-inline` | globals.css:1030, 1103 |
| Acciones de fila | `.row-action`, `.row-action--danger`, `.admin-actions`, `.admin-action--reveal`, `.admin-action--danger` | globals.css:1245–1345 |
| Botones | `.btn`, `.btn--primary`, `.btn--secondary`, `.btn--sm`, `.btn--danger-quiet` | globals.css:1719–1784, 3102–3137, 2523 |
| Carga masiva | `.bulk-upload`, `.bulk-upload-dropzone` | globals.css:1784 |
| Asignación | `.assignment-page`, `.assignment-metric`, `.assignment-workspace`, `.assignment-tabs`, `.assignment-tab`, `.assignment-panel`, `.assignment-list-header`, `.assignment-action-bar`, `.assignment-selection-copy`, `.assignment-limit-message`, `.assignment-search-clear`, `.assignment-checkbox`, `.assignment-empty`, `.assignment-modal`, `.assignment-modal--narrow`, `.assignment-review`, `.assignment-option-empty`, `.assignment-modal-summary`, `.assignment-validation`, `.assignment-context`, `.assignment-field-error` | globals.css:2553–3041 |

Clases equivalentes de la maqueta (`diseno/maqueta_Inec/Inec/css/components.css`):
`.admin-action`, `.admin-action--danger`, `.admin-action--reveal`, `.admin-actions`, `.app-alert`, `.app-alert--success`,
`.btn`, `.btn--danger-quiet`, `.btn--primary`, `.btn--secondary`, `.btn--sm`, `.chip`, `.chip--assigned`, `.chip--available`,
`.chip--danger`, `.chip--warning`, `.credential-cell`, `.credential-mask`, `.custom-select`, `.data-table`, `.field-inline`,
`.form-field`, `.icon-sprite`, `.id-badge`, `.inventory-search`, `.is-active`, `.metric-card`, `.metric-card--attention`,
`.metric-card--with-chart`, `.modal-backdrop`, `.modal-dialog`, `.modal-open`, `.pagination-button`, `.privacy-chip`,
`.privacy-chip--revealed`, `.segmented-control`, `.sort-button`, `.sort-icon`, `.sortable-header`, `.table-pagination`,
`.table-scroll`, `.table-shell`.

## Reglas de uso

- Los tokens se usan por rol semántico (`--color-primary-500`), nunca por nombre visual del color (globals.css:11–14).
- En artboards nuevos, las clases de la app (`globals.css`) mandan sobre las de la maqueta cuando difieren.
