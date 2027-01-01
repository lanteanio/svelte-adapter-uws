/*
 * The least a path can cost: read what arrived, copy the bytes of the answer,
 * and make one system call for each receiver and turn of the loop. No JSON, no
 * JavaScript, no limits. It is no server for anything but this benchmark.
 *
 *   cc -O3 -o floor floor.c
 *   PORT=1234 ANSWER=answer.bin ./floor     every request gets the bytes of the file
 *   PORT=1234 ./floor                       WebSocket: echo, send and publish
 */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/tcp.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/socket.h>
#include <unistd.h>

struct buffer { char *data; size_t used, size; };
struct client { int fd, open, reader, dirty; struct buffer in, out; };

static struct client *clients[70000], *readers[70000], *dirty[70000];
static int reader_count, dirty_count, queue;
static struct buffer shared; /* what every reader gets in this turn */
static char *answer;
static size_t answer_size;

static void add(struct buffer *b, const void *data, size_t size) {
	if (b->used + size > b->size) {
		b->size = (b->used + size) * 2;
		b->data = realloc(b->data, b->size);
	}
	memcpy(b->data + b->used, data, size);
	b->used += size;
}

static void mark(struct client *c) {
	if (!c->dirty) { c->dirty = 1; dirty[dirty_count++] = c; }
}

static void frame(struct buffer *b, int opcode, const char *head, const char *body, size_t size, const char *tail) {
	size_t h = strlen(head), t = strlen(tail), all = h + size + t;
	unsigned char start[10] = { (unsigned char) (0x80 | opcode) };
	int n = 2;
	if (all < 126) start[1] = (unsigned char) all;
	else if (all < 65536) { start[1] = 126; start[2] = (unsigned char) (all >> 8); start[3] = (unsigned char) all; n = 4; }
	else { start[1] = 127; for (int i = 0; i < 8; i++) start[2 + i] = (unsigned char) ((uint64_t) all >> (56 - 8 * i)); n = 10; }
	add(b, start, n);
	add(b, head, h);
	add(b, body, size);
	add(b, tail, t);
}

static void message(struct client *c, int opcode, char *body, size_t size) {
	if (opcode == 2) { frame(&c->out, 2, "", body, size, ""); mark(c); return; }
	if (size > 9 && !memcmp(body, "{\"op\":\"", 7)) {
		switch (body[7]) {
			case 'r': frame(&c->out, 1, "", body, size, ""); mark(c); return;
			case 's': frame(&c->out, 1, "{\"topic\":\"bench\",\"event\":\"echo\",\"data\":", body, size, "}"); mark(c); return;
			case 'p': frame(&shared, 1, "{\"topic\":\"bench\",\"event\":\"message\",\"data\":", body, size, "}"); return;
			default: return;
		}
	}
	if (size > 20 && !memcmp(body, "{\"type\":\"subscribe\"", 19)) {
		if (strstr(body, "\"bench\"") && !c->reader) { c->reader = 1; readers[reader_count++] = c; }
		const char *ack = "{\"type\":\"subscribed\",\"topic\":\"bench\",\"ref\":1}";
		frame(&c->out, 1, "", ack, strlen(ack), "");
		mark(c);
	}
}

/* Returns how many bytes of the input are done. */
static size_t websocket(struct client *c, char *in, size_t size) {
	size_t at = 0;
	if (!c->open) {
		char *end = memmem(in, size, "\r\n\r\n", 4);
		if (!end) return 0;
		const char *hello = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n";
		add(&c->out, hello, strlen(hello));
		frame(&c->out, 1, "", "{\"type\":\"welcome\"}", 18, "");
		mark(c);
		c->open = 1;
		at = (size_t) (end - in) + 4;
	}
	while (size - at >= 6) {
		unsigned char *p = (unsigned char *) in + at;
		size_t length = p[1] & 127, head = 2;
		if (length == 126) { length = (size_t) p[2] << 8 | p[3]; head = 4; }
		else if (length == 127) { if (size - at < 14) break; length = 0; for (int i = 0; i < 8; i++) length = length << 8 | p[2 + i]; head = 10; }
		if (size - at < head + 4 + length) break;
		unsigned char *key = p + head, *body = key + 4;
		uint32_t part;
		memcpy(&part, key, 4);
		uint64_t mask = (uint64_t) part << 32 | part, word;
		size_t i = 0;
		for (; i + 8 <= length; i += 8) { memcpy(&word, body + i, 8); word ^= mask; memcpy(body + i, &word, 8); }
		for (; i < length; i++) body[i] ^= key[i & 3];
		unsigned char saved = body[length];
		body[length] = 0;
		if ((p[0] & 15) <= 2) message(c, p[0] & 15, (char *) body, length);
		body[length] = saved;
		at += head + 4 + length;
	}
	return at;
}

static size_t http(struct client *c, char *in, size_t size) {
	size_t at = 0;
	while (at < size) {
		char *end = memmem(in + at, size - at, "\r\n\r\n", 4);
		if (!end) break;
		size_t body = 0, head = (size_t) (end - in) + 4 - at;
		if (in[at] == 'P') { char *length = memmem(in + at, head, "Content-Length: ", 16); if (length) body = strtoul(length + 16, NULL, 10); }
		if (size - at < head + body) break;
		at += head + body;
		add(&c->out, answer, answer_size);
		mark(c);
	}
	return at;
}

static void drop(struct client *c) {
	if (c->reader) for (int i = 0; i < reader_count; i++) if (readers[i] == c) { readers[i] = readers[--reader_count]; break; }
	close(c->fd);
	clients[c->fd] = NULL;
	free(c->in.data);
	free(c->out.data);
	free(c);
}

/* One call for everything one client gets. What does not fit waits for the next turn. */
static void flush(struct client *c, struct buffer *b) {
	ssize_t sent = send(c->fd, b->data, b->used, MSG_NOSIGNAL);
	if (sent < 0) sent = 0;
	if ((size_t) sent == b->used) { if (b == &c->out) b->used = 0; return; }
	if (b == &c->out) { memmove(b->data, b->data + sent, b->used - (size_t) sent); b->used -= (size_t) sent; }
	else add(&c->out, b->data + sent, b->used - (size_t) sent);
	struct epoll_event want = { .events = EPOLLIN | EPOLLOUT, .data.fd = c->fd };
	epoll_ctl(queue, EPOLL_CTL_MOD, c->fd, &want);
}

int main(void) {
	int one = 1, server = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0);
	struct sockaddr_in address = { .sin_family = AF_INET, .sin_port = htons((uint16_t) atoi(getenv("PORT"))), .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
	setsockopt(server, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
	if (bind(server, (struct sockaddr *) &address, sizeof address) || listen(server, 1024)) { perror("listen"); return 1; }
	if (getenv("ANSWER")) {
		FILE *file = fopen(getenv("ANSWER"), "rb");
		if (!file) { perror("answer"); return 1; }
		fseek(file, 0, SEEK_END);
		answer_size = (size_t) ftell(file);
		rewind(file);
		answer = malloc(answer_size);
		if (fread(answer, 1, answer_size, file) != answer_size) return 1;
	}
	queue = epoll_create1(0);
	struct epoll_event event = { .events = EPOLLIN, .data.fd = server }, events[1024];
	epoll_ctl(queue, EPOLL_CTL_ADD, server, &event);
	static char input[1 << 20];
	for (;;) {
		int ready = epoll_wait(queue, events, 1024, -1);
		for (int i = 0; i < ready; i++) {
			int fd = events[i].data.fd;
			if (fd == server) {
				int next = accept4(server, NULL, NULL, SOCK_NONBLOCK);
				if (next < 0) continue;
				setsockopt(next, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
				clients[next] = calloc(1, sizeof(struct client));
				clients[next]->fd = next;
				event.data.fd = next;
				epoll_ctl(queue, EPOLL_CTL_ADD, next, &event);
				continue;
			}
			struct client *c = clients[fd];
			if (!c) continue;
			if (events[i].events & EPOLLOUT) {
				struct epoll_event want = { .events = EPOLLIN, .data.fd = fd };
				epoll_ctl(queue, EPOLL_CTL_MOD, fd, &want);
				if (c->out.used) mark(c);
			}
			if (!(events[i].events & (EPOLLIN | EPOLLHUP | EPOLLERR))) continue;
			ssize_t got = recv(fd, input, sizeof input - 1, 0);
			if (got < 0 && errno == EAGAIN) continue;
			if (got <= 0) { if (!c->dirty) drop(c); else shutdown(fd, SHUT_RDWR); continue; }
			char *in = input;
			size_t size = (size_t) got;
			if (c->in.used) { add(&c->in, input, size); size = c->in.used; add(&c->in, "", 1); c->in.used--; in = c->in.data; }
			size_t done = answer ? http(c, in, size) : websocket(c, in, size);
			if (in == input) { if (done < size) add(&c->in, in + done, size - done); }
			else { memmove(in, in + done, size - done); c->in.used = size - done; }
		}
		if (shared.used) { for (int i = 0; i < reader_count; i++) { if (readers[i]->out.used) { add(&readers[i]->out, shared.data, shared.used); mark(readers[i]); } else flush(readers[i], &shared); } shared.used = 0; }
		for (int i = 0; i < dirty_count; i++) { dirty[i]->dirty = 0; if (dirty[i]->out.used) flush(dirty[i], &dirty[i]->out); }
		dirty_count = 0;
	}
}
