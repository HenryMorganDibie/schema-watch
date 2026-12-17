import 'dart:convert';
import 'package:http/http.dart' as http;

const baseUrl = 'https://api.example.com';

class UserService {
  Future<String> fetchUserId(String id) async {
    final res = await http.get(Uri.parse('$baseUrl/api/users/$id'));
    final json = jsonDecode(res.body);
    return json['userId'] as String;
  }
}
