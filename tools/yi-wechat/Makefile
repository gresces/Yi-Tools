BUN ?= bun

PREFIX ?= $(HOME)/.local
BINDIR ?= $(PREFIX)/bin
UNITDIR ?= $(HOME)/.config/systemd/user

BIN := yi-wechat
SOURCE := yi-wechat.js

.PHONY: all install uninstall test clean

all: $(BIN)

node_modules: package.json
	$(BUN) install

$(BIN): $(SOURCE) node_modules
	$(BUN) build --compile $(SOURCE) --outfile $(BIN)

install: $(BIN)
	install -Dm755 $(BIN) $(BINDIR)/$(BIN)
	install -Dm644 yi-wechat.service $(UNITDIR)/$(BIN).service

uninstall:
	rm -f $(BINDIR)/$(BIN) $(UNITDIR)/$(BIN).service

test: $(BIN)
	./$(BIN) --version
	./$(BIN) --help >/dev/null
	./$(BIN) --check >/dev/null

clean:
	rm -f $(BIN)
	rm -rf node_modules
