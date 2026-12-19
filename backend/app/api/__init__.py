"""FastAPI routers (auth, finance, admin, master_data, files)."""

from app.api import admin, auth, files, finance, master_data

__all__ = ["admin", "auth", "files", "finance", "master_data"]
