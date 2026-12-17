# -*- coding: utf-8 -*-

import os
import sys
import psycopg2
import psycopg2.extras
import psycopg2.pool
from flask import current_app, g

os.environ["PGCLIENTENCODING"] = "utf-8"
os.environ["LC_MESSAGES"] = "C"

# Sob Gunicorn com worker gevent, habilita I/O cooperativo do psycopg2 para
# que consultas ao RDS não bloqueiem streams SSE nem outras requisições.
try:
    _gevent_monkey = sys.modules.get("gevent.monkey")
    if _gevent_monkey is not None and _gevent_monkey.is_module_patched("socket"):
        from psycogreen.gevent import patch_psycopg
        patch_psycopg()
except Exception:
    pass

SCHEMA = """
-- ---------------------------------------------------------------------
-- Central de Chamados (PostgreSQL)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS enfermagem_chamados (
    id SERIAL PRIMARY KEY,
    andar VARCHAR(100) NOT NULL,
    leito VARCHAR(100) NOT NULL,
    categoria VARCHAR(100) NOT NULL,
    subcategoria VARCHAR(100) NOT NULL,
    detalhe TEXT,
    gravidade_base INT NOT NULL DEFAULT 0,
    status VARCHAR(50) NOT NULL DEFAULT 'pendente',
    profissional_responsavel VARCHAR(255),
    atribuido_por VARCHAR(255),
    criado_em VARCHAR(50) NOT NULL,
    inicio_atendimento VARCHAR(50),
    finalizado_em VARCHAR(50),
    avaliacao INT,
    comentario_avaliacao TEXT
);
CREATE INDEX IF NOT EXISTS idx_enf_status ON enfermagem_chamados (status);
CREATE INDEX IF NOT EXISTS idx_enf_leito ON enfermagem_chamados (leito);
CREATE INDEX IF NOT EXISTS idx_enf_criado_em ON enfermagem_chamados (criado_em);
CREATE INDEX IF NOT EXISTS idx_enf_andar_status_criado ON enfermagem_chamados (andar, status, criado_em);

CREATE TABLE IF NOT EXISTS enfermagem_leitos_inativos (
    andar VARCHAR(100) NOT NULL,
    leito VARCHAR(100) NOT NULL,
    desde VARCHAR(50) NOT NULL,
    PRIMARY KEY (andar, leito)
);

CREATE TABLE IF NOT EXISTS enfermagem_config (
    chave VARCHAR(191) PRIMARY KEY,
    valor TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS enfermagem_acesso_leitos (
    andar VARCHAR(100) NOT NULL,
    leito VARCHAR(100) NOT NULL,
    ultimo_acesso_em VARCHAR(50),
    expirado_em VARCHAR(50),
    PRIMARY KEY (andar, leito)
);

-- ---------------------------------------------------------------------
-- Central de Hotelaria
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS hotelaria_chamados (
    id SERIAL PRIMARY KEY,
    leito VARCHAR(100) NOT NULL,
    servico VARCHAR(100) NOT NULL,
    descricao TEXT NOT NULL,
    status VARCHAR(50) NOT NULL DEFAULT 'pendente',
    origem VARCHAR(50) NOT NULL DEFAULT 'hotelaria',
    criado_em VARCHAR(50) NOT NULL,
    iniciado_em VARCHAR(50),
    finalizado_em VARCHAR(50),
    confirmacao_resolucao VARCHAR(50) NOT NULL DEFAULT 'nao_aplicavel',
    prazo_confirmacao VARCHAR(50),
    andar VARCHAR(100),
    profissional_responsavel VARCHAR(255)
);
CREATE INDEX IF NOT EXISTS idx_hotel_status ON hotelaria_chamados (status);
CREATE INDEX IF NOT EXISTS idx_hotel_leito ON hotelaria_chamados (leito);
CREATE INDEX IF NOT EXISTS idx_hotel_criado_em ON hotelaria_chamados (criado_em);
CREATE INDEX IF NOT EXISTS idx_hotel_andar_status_criado ON hotelaria_chamados (andar, status, criado_em);

CREATE TABLE IF NOT EXISTS hotelaria_mensagens (
    id SERIAL PRIMARY KEY,
    chamado_id INT NOT NULL REFERENCES hotelaria_chamados (id) ON DELETE CASCADE,
    remetente VARCHAR(100) NOT NULL,
    mensagem TEXT NOT NULL,
    criado_em VARCHAR(50) NOT NULL,
    lida_central INT NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_hotel_msg_chamado ON hotelaria_mensagens (chamado_id);

CREATE TABLE IF NOT EXISTS hotelaria_avaliacoes (
    id SERIAL PRIMARY KEY,
    chamado_id INT NOT NULL UNIQUE REFERENCES hotelaria_chamados (id) ON DELETE CASCADE,
    estrelas INT NOT NULL,
    comentario TEXT,
    criado_em VARCHAR(50) NOT NULL
);

-- ---------------------------------------------------------------------
-- Notificações Web Push (Enfermagem e Hotelaria)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS push_inscricoes (
    id SERIAL PRIMARY KEY,
    modulo VARCHAR(32) NOT NULL,
    usuario VARCHAR(255) NOT NULL,
    andares_permitidos TEXT,
    endpoint TEXT NOT NULL,
    p256dh VARCHAR(255) NOT NULL,
    auth VARCHAR(255) NOT NULL,
    ativo BOOLEAN NOT NULL DEFAULT TRUE,
    criado_em VARCHAR(50) NOT NULL,
    atualizado_em VARCHAR(50) NOT NULL,
    ultimo_uso_em VARCHAR(50),
    falhas_consecutivas INT NOT NULL DEFAULT 0,
    UNIQUE (modulo, endpoint)
);
CREATE INDEX IF NOT EXISTS idx_push_modulo_ativo ON push_inscricoes (modulo, ativo);
"""


def _kwargs_postgres(cfg):
    return {
        "host": cfg.get("PGHOST", "localhost"),
        "user": cfg.get("PGUSER", "postgres"),
        "password": cfg.get("PGPASSWORD"),
        "dbname": cfg.get("PGDATABASE", "central_chamados"),
        "port": cfg.get("PGPORT", 5432),
        "client_encoding": "utf8",
        "cursor_factory": psycopg2.extras.RealDictCursor,
    }


def _conectar_postgres(cfg):
    try:
        return psycopg2.connect(**_kwargs_postgres(cfg))
    except UnicodeDecodeError as exc:
        # No Windows, o libpq pode retornar erros do PostgreSQL em CP1252
        # (ex.: "autenticação falhou"), causando UnicodeDecodeError no psycopg2.
        msg = exc.object.decode("cp1252", errors="replace").strip()
        raise psycopg2.OperationalError(msg) from exc


def _obter_pool(app):
    pool = app.extensions.get("pg_pool")
    if pool is None:
        try:
            pool = psycopg2.pool.ThreadedConnectionPool(
                minconn=1,
                maxconn=int(app.config.get("PGPOOL_MAX", 15)),
                **_kwargs_postgres(app.config),
            )
        except UnicodeDecodeError as exc:
            msg = exc.object.decode("cp1252", errors="replace").strip()
            raise psycopg2.OperationalError(msg) from exc
        app.extensions["pg_pool"] = pool
    return pool


def get_db():
    if "db" not in g:
        pool = _obter_pool(current_app._get_current_object())
        conn = pool.getconn()
        # Garante que conexões recicladas após reinício do RDS sejam substituídas.
        if conn.closed:
            pool.putconn(conn, close=True)
            conn = pool.getconn()
        g.db = conn
    return g.db


def close_db(_exc=None):
    db = g.pop("db", None)
    if db is None:
        return
    pool = current_app.extensions.get("pg_pool")
    if pool is None:
        if not db.closed:
            db.close()
        return
    if db.closed:
        pool.putconn(db, close=True)
        return
    try:
        # Limpa qualquer transação abortada/pendente antes de devolver ao pool.
        db.rollback()
        pool.putconn(db)
    except Exception:
        pool.putconn(db, close=True)


_MIGRACOES_COLUNAS = {
    "enfermagem_chamados": [
        ("atribuido_por", "VARCHAR(255)"),
    ],
    "hotelaria_chamados": [
        ("andar", "VARCHAR(100)"),
        ("profissional_responsavel", "VARCHAR(255)"),
    ],
}


def _aplicar_migracoes(db):
    with db.cursor() as cursor:
        for tabela, colunas in _MIGRACOES_COLUNAS.items():
            cursor.execute(
                "SELECT column_name FROM information_schema.columns WHERE table_name = %s",
                (tabela,),
            )
            existentes = {row["column_name"] for row in cursor.fetchall()}
            for nome_coluna, tipo_coluna in colunas:
                if nome_coluna not in existentes:
                    cursor.execute(f"ALTER TABLE {tabela} ADD COLUMN {nome_coluna} {tipo_coluna}")
    db.commit()


def init_db(app):
    with app.app_context():
        db = get_db()
        with db.cursor() as cursor:
            cursor.execute(SCHEMA)
        db.commit()
        _aplicar_migracoes(db)
        if app.config.get("DADOS_DEMO"):
            from dados_demo import popular_se_vazio
            if popular_se_vazio(db):
                app.logger.info("Banco vazio: dados de demonstração inseridos.")
        close_db()
    app.teardown_appcontext(close_db)


def nova_conexao_standalone(app):
    """Conexão avulsa para uso FORA do contexto de requisição."""
    return _conectar_postgres(app.config)
