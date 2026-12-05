# Servicio de preview IDML (DesignCraft)

API FastAPI que renderiza un IDML con el CLI headless de DesignCraft (`designcraft-cli`) y devuelve un PNG por página, el PDF y la capacidad de texto de cada frame etiquetado (`ScriptLabel`).

## Requisitos
- Python >= 3.10 y [uv](https://docs.astral.sh/uv/).
- `designcraft-cli` (ver `SERVER_SETUP.md`). La ruta se define con la variable `DC_BIN` (por defecto `/opt/designcraft/usr/bin/designcraft-cli`).
- Fuentes del IDML instaladas en el sistema (fontconfig); `Fonts/` contiene las usadas por el proyecto.

## Ejecutar en local
```bash
export DC_BIN=$HOME/.local/bin/designcraft-cli
./start_api.sh        # uvicorn app:app en :8000 con --reload
```

## Endpoints
### `POST /analyze` (multipart/form-data)
| Campo | Tipo | Descripción |
|---|---|---|
| `file` | archivo | IDML |
| `images` | archivos (opcional, repetible) | Imágenes; se reenlazan por nombre de archivo |
| `mode` | `page` \| `template` | Por defecto `page`; otro valor responde 422 |
| `fill_threshold` | float (0, 1] | Por defecto `0.9`; bajo ese llenado el estado es `underfill` |

Respuesta:
```json
{
  "jobId": "<32 hex>",
  "pages": [{"index": 1, "width": 612, "height": 792, "pxWidth": 1224, "pxHeight": 1584, "png": "assets/<jobId>/page-001.png"}],
  "frames": [{"label": "...", "storyId": "...", "frameIds": ["..."], "page": 1,
              "bounds": [x0, y0, x1, y1], "chars": 0, "words": 0,
              "capacityChars": 0, "capacityWords": 0, "oversetChars": 0, "oversetWords": 0,
              "fillPct": 0.0, "status": "ok|overflow|underfill|empty"}],
  "pdf": "assets/<jobId>/document.pdf",
  "warnings": []
}
```
`bounds` está en puntos relativos a la página. Las URLs son relativas al servicio.

### `GET /assets/{jobId}/{file}`
Sirve `page-NNN.png` o `document.pdf` de un job. Los jobs se eliminan a los 10 minutos (404 después).

### Otros
`GET /health`, `POST /logs`, `GET /logs`, `GET /logs/export`.

## Tests
```bash
DC_BIN=$HOME/.local/bin/designcraft-cli uv run --no-project \
  --with pytest --with fastapi==0.115.5 --with python-multipart==0.0.12 \
  --with httpx==0.27.0 --with pydantic python -m pytest tests
```
O con el grupo de desarrollo: `uv run --group dev pytest tests`.

## Docker
```bash
docker compose build preview-service   # desde la raíz del repo
```
La imagen descarga el AppImage de DesignCraft (`ARG DESIGNCRAFT_VERSION`) y lo extrae en `/opt/designcraft`.
