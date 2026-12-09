# Dockerfile para el servicio de previsualización
# Pipeline: IDML → designcraft-cli (PNG por página + PDF + capacidad por frame)
FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1
ENV PYTHONUNBUFFERED=1

# El CLI de DesignCraft solo enlaza libc/libm/libgcc; fontconfig para las fuentes
RUN apt-get update && apt-get install -y --no-install-recommends \
    curl \
    ca-certificates \
    fontconfig \
    fonts-liberation \
    fonts-dejavu-core \
    poppler-utils \
    && rm -rf /var/lib/apt/lists/*

# DesignCraft (AppImage extraído, no requiere FUSE)
ARG DESIGNCRAFT_VERSION=0.22.0
RUN curl -fsSL -o /tmp/designcraft.AppImage \
      "https://github.com/storytold/designcraft/releases/download/v${DESIGNCRAFT_VERSION}/designcraft-${DESIGNCRAFT_VERSION}-linux-x86_64.AppImage" \
    && chmod +x /tmp/designcraft.AppImage \
    && cd /tmp && ./designcraft.AppImage --appimage-extract >/dev/null \
    && mv /tmp/squashfs-root /opt/designcraft \
    && rm /tmp/designcraft.AppImage \
    && /opt/designcraft/usr/bin/designcraft-cli --version

ENV DC_BIN=/opt/designcraft/usr/bin/designcraft-cli

WORKDIR /app

# Dependencias Python
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Fuentes al sistema y a /app/Fonts
COPY Fonts /usr/share/fonts/truetype/custom
COPY Fonts /app/Fonts
RUN fc-cache -f

# Código del servicio
COPY *.py ./

# Datos persistentes (volúmenes en producción): base de páginas y fotos subidas
RUN mkdir -p /app/database /app/uploads/pages

EXPOSE 8000

CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000"]
