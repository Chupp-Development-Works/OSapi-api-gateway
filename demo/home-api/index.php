<?php
declare(strict_types=1);

// Demo guestbook API. Run: php -S 127.0.0.1:8080 index.php

function respond(int $status, array $body): never
{
    http_response_code($status);
    header('Content-Type: application/json');
    header('Cache-Control: no-store');
    echo json_encode($body, JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE);
    exit;
}

function field(array $input, string $name, int $max): string
{
    $value = $input[$name] ?? null;
    $value = is_string($value) ? trim($value) : '';
    // The /u flag makes this count characters and reject invalid UTF-8.
    if (preg_match('/^.{1,' . $max . '}$/us', $value) !== 1) {
        respond(422, ['error' => "invalid_$name"]);
    }
    return $value;
}

if (parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH) !== '/api/posts') {
    respond(404, ['error' => 'not_found']);
}

$db = new PDO('sqlite:' . (getenv('DB_PATH') ?: __DIR__ . '/guestbook.sqlite'));
$db->setAttribute(PDO::ATTR_TIMEOUT, 5);
$db->exec('CREATE TABLE IF NOT EXISTS posts (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
)');

switch ($_SERVER['REQUEST_METHOD']) {
    case 'GET':
    case 'HEAD':
        $posts = $db->query('SELECT id, name, message, created_at FROM posts ORDER BY id DESC LIMIT 50');
        respond(200, ['posts' => $posts->fetchAll(PDO::FETCH_ASSOC)]);

    case 'POST':
        // Requiring JSON stops plain HTML forms on other sites from posting here.
        if (!str_starts_with($_SERVER['CONTENT_TYPE'] ?? '', 'application/json')) {
            respond(415, ['error' => 'json_required']);
        }
        $input = json_decode(file_get_contents('php://input', length: 16384), true);
        if (!is_array($input)) {
            respond(400, ['error' => 'invalid_json']);
        }
        $name = field($input, 'name', 40);
        $message = field($input, 'message', 500);
        $db->prepare('INSERT INTO posts (name, message) VALUES (?, ?)')->execute([$name, $message]);
        respond(201, ['id' => (int) $db->lastInsertId()]);

    default:
        respond(405, ['error' => 'method_not_allowed']);
}
