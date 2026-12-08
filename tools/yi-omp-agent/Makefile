PREFIX ?= $(HOME)/.local
BINDIR ?= $(PREFIX)/bin
UNITDIR ?= $(HOME)/.config/systemd/user

BIN := yi-omp-agent
SCRIPT := yi-omp-agent.py

.PHONY: all install uninstall test clean

all:
	@echo "yi-omp-agent is a Python 3 script; nothing to build."

install:
	install -Dm755 $(SCRIPT) $(BINDIR)/$(BIN)
	install -Dm644 yi-omp-agent.service $(UNITDIR)/$(BIN).service

uninstall:
	rm -f $(BINDIR)/$(BIN) $(UNITDIR)/$(BIN).service

test:
	python3 -m py_compile $(SCRIPT)
	./$(SCRIPT) --version
	./$(SCRIPT) --help >/dev/null
	./$(SCRIPT) --check >/dev/null

clean:
	rm -rf __pycache__
