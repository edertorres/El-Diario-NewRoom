# Instalación del servidor de preview (headless)

Guía para Ubuntu/Debian 22.04+ sin interfaz gráfica. El servicio usa `designcraft-cli`; no requiere X ni FUSE.

## 1. Paquetes del sistema
```bash
sudo apt update
sudo apt install -y curl ca-certificates fontconfig python3-pip
```
El CLI solo enlaza libc/libm/libgcc (verificable con `ldd`).

## 2. DesignCraft (AppImage extraído)
```bash
VER=0.22.0
curl -fsSL -o /tmp/designcraft.AppImage \
  "https://github.com/storytold/designcraft/releases/download/v${VER}/designcraft-${VER}-linux-x86_64.AppImage"
chmod +x /tmp/designcraft.AppImage
cd /tmp && ./designcraft.AppImage --appimage-extract
sudo mv /tmp/squashfs-root /opt/designcraft
/opt/designcraft/usr/bin/designcraft-cli --version
```
Define la ruta del binario con `DC_BIN` (por defecto `/opt/designcraft/usr/bin/designcraft-cli`):
```bash
export DC_BIN=/opt/designcraft/usr/bin/designcraft-cli
```

## 3. Fuentes
Las fuentes se toman de fontconfig. Instala las del IDML (p. ej. las de `preview-service/Fonts`):
```bash
sudo mkdir -p /usr/share/fonts/truetype/custom
sudo cp -r Fonts/* /usr/share/fonts/truetype/custom/
sudo fc-cache -fv
fc-list | grep -i "<NombreDeFuente>"
```

## 4. Servicio
```bash
cd preview-service
uv sync
DC_BIN=$DC_BIN uv run uvicorn app:app --host 0.0.0.0 --port 8000
```
Comprobación: `curl http://localhost:8000/health`.

Prueba del endpoint:
```bash
curl -F file=@4.idml -F mode=page http://localhost:8000/analyze
```
Contrato de `/analyze` y `/assets/{jobId}/{file}`: ver `README.md`.

## 5. Tests
```bash
DC_BIN=$DC_BIN uv run --no-project --with pytest --with fastapi==0.115.5 \
  --with python-multipart==0.0.12 --with httpx==0.27.0 --with pydantic \
  python -m pytest tests
```

## 6. Docker
```bash
docker compose build preview-service
docker compose up preview-service
```
En producción el límite de memoria del backend es 1 GB (`docker-compose.prod.yml`).
