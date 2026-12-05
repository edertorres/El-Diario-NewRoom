#!/bin/bash

# Directorio base del script
DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
cd "$DIR"

# Activar entorno virtual si existe
if [ -d "venv" ]; then
    source venv/bin/activate
fi

# DesignCraft CLI: define DC_BIN si no está en /opt/designcraft/usr/bin/designcraft-cli
export DC_BIN="${DC_BIN:-$HOME/.local/bin/designcraft-cli}"

# Iniciar la API con Uvicorn
echo "Iniciando API de Preview..."
uv run uvicorn app:app --host 0.0.0.0 --port 8000 --reload
