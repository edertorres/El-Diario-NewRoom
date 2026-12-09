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

### Páginas de la edición (`pages_store.py`)
La página vive en el servidor: textos por nota (con `version`), ajustes de "Ajustar", fotos y estado de envío. SQLite en modo WAL en `database/pages.db`; las fotos en `uploads/pages/<clave>/`.
Todas las rutas piden `Authorization: Bearer <access token de Google>` (se valida contra userinfo, con caché de 5 min). Clave de página: `AAAA-MM-DD|NN`.

| Ruta | Qué hace |
| --- | --- |
| `GET /pages/{key}` | registro completo (`exists`, notas, bloqueos, fotos, `seq`, `me`) |
| `PUT /pages/{key}` | crea la página o cambia metadatos (`template_source`, `con_aviso`, carpetas) |
| `PUT /pages/{key}/stories/{label}` | guarda texto y/o ajuste con `base_version`: 409 si cambió (trae `current`), 423 si otra persona la tiene bloqueada |
| `POST` / `DELETE /pages/{key}/locks/{label}` | toma o renueva (90 s) / suelta el bloqueo de la nota |
| `GET /pages/{key}/changes?since=<seq>` | notas cambiadas, bloqueos vigentes y fotos (sondeo) |
| `POST` / `GET` / `DELETE /pages/{key}/images/{label}` | foto de una etiqueta (multipart, máx. 25 MB) |
| `POST /pages/{key}/sent` | marca la página como enviada a diagramación |
| `GET /editions/{AAAA-MM-DD}/summary` | estado de las páginas de la edición (planillo) |

Variables de entorno: `ALLOWED_EMAILS` y `ALLOWED_EMAIL_DOMAINS` (listas separadas por comas; si ninguna está definida entra cualquier cuenta de Google válida; 403 si el correo no está) y, solo para pruebas, `GOOGLE_USERINFO_URL` (userinfo simulado).
En producción hay que montar `/app/database` (base de datos) y `/app/uploads` (fotos) como volúmenes para que sobrevivan a un redeploy.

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
