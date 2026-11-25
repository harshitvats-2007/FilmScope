"""Configuration loader for FilmScope."""

from __future__ import annotations

import os
from pathlib import Path
from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = BASE_DIR / "data"
UPLOAD_DIR = DATA_DIR / "uploads"
DB_PATH = DATA_DIR / "filmscope.db"

load_dotenv(BASE_DIR / ".env")


class Config:
    """Application settings loaded from environment variables."""

    SECRET_KEY: str = os.getenv("SECRET_KEY", "filmscope-dev-secret")
    GEMINI_API_KEY: str = os.getenv("GEMINI_API_KEY", "").strip()
    OMDB_API_KEY: str = os.getenv("OMDB_API_KEY", "").strip()
    GEMINI_MODEL: str = os.getenv("GEMINI_MODEL", "gemini-2.5-flash")
    PORT: int = int(os.getenv("PORT", "5000"))
    REQUEST_TIMEOUT: int = 8
    MAX_UPLOAD_MB: int = 8


def ensure_directories() -> None:
    """Ensure local data and upload directories exist."""
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
