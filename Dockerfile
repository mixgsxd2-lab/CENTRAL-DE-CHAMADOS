# syntax=docker/dockerfile:1
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PORT=8000

WORKDIR /app

COPY requirements.txt .
RUN pip install -r requirements.txt

COPY . .

# Usuário não-root. O banco agora é o PostgreSQL (ver PG* em config.py),
# acessado pela rede — não há mais volume de dados de banco neste container.
RUN useradd --system --uid 10001 --no-create-home app \
    && chown -R app:app /app
USER 10001

EXPOSE 8000

# 1 worker com gevent: mantém o limitador de login (memória), o barramento SSE
# e a tarefa de segundo plano da Hotelaria no mesmo processo, suportando
# centenas de conexões SSE simultâneas sem travar threads.
CMD ["sh", "-c", "exec gunicorn app:app --bind 0.0.0.0:${PORT} --worker-class gevent --workers 1 --worker-connections 500 --timeout 120 --graceful-timeout 30 --access-logfile -"]
